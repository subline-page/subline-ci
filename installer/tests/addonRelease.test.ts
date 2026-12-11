/**
 * The browser add-on in a release (spec 0.2.8, Browser add-on 4 and 5):
 * `pnpm release` builds both store zips, refuses any zip that is not this
 * release's, and puts the released ones (Chromium; Firefox is held back)
 * beside the app so SHA256SUMS covers them; scripts/publish-release.sh
 * attaches them to the GitHub release. Store
 * submission stays the owner's (docs/RELEASING.md).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    ADDON_BUNDLE_NEEDLES,
    ADDON_TARGETS,
    ADDON_ZIP_MAX_BYTES,
    ADDON_ZIP_MIN_BYTES,
    type AddonZipExpected,
    type AddonZipFacts,
    addonVersionProblem,
    addonZipFiles,
    addonZipName,
    addonZipProblems,
    checkAddonZips,
    placeAddonZips,
    readAddonZipFacts,
    RELEASED_ADDON_TARGETS
} from "../packaging/addonRelease";
import { ADDON_VERSION, chromiumManifest, firefoxManifest, PACKAGED_FILES } from "../scripts/webManifest.mjs";
import { jsCode, shCode } from "./scriptCode";

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const ROOT = dirname(INSTALLER_DIR);
const RELEASE = readFileSync(join(INSTALLER_DIR, "scripts", "release.mjs"), "utf8");
const MAIN = jsCode(RELEASE.slice(RELEASE.indexOf("async function main()")));
const PUBLISH_TEXT = readFileSync(join(ROOT, "scripts", "publish-release.sh"), "utf8");
const PUBLISH = shCode(PUBLISH_TEXT);
const ASSETS_SH = join(ROOT, "scripts", "releaseAssets.sh");
const BUILD_ID = "0123456789abcdef";

const filesFor = (target: "chromium" | "firefox") => [
    "manifest.json", "LICENSE", "SUBLINE-SOURCE.txt",
    "dist/Vencord.js", "dist/Vencord.css", "dist/Vencord.js.LEGAL.txt",
    ...PACKAGED_FILES[target]
];
const ZIP_READER = {
    size: (path: string) => statSync(path).size,
    unzip: (args: readonly string[]) => {
        const r = spawnSync("unzip", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        if (r.status !== 0) throw new Error(`unzip ${args.join(" ")}: ${r.status}`);
        return r.stdout;
    }
};
const expectedFor = (target: "chromium" | "firefox"): AddonZipExpected => ({
    manifest: target === "chromium" ? chromiumManifest() : firefoxManifest(),
    files: filesFor(target),
    buildId: BUILD_ID
});
const goodFacts = (target: "chromium" | "firefox"): AddonZipFacts => ({
    bytes: 210_000,
    files: filesFor(target),
    manifestJson: JSON.stringify(expectedFor(target).manifest, null, 4),
    vencordJs: `x;name:"VcTranslate";${BUILD_ID};e.plugins.VcTranslate.enabled=!0;`
});

describe("the add-on zips' names", () => {
    it("are buildWeb.mjs's: subline-<target>-<version>.zip, Chromium first", () => {
        expect(ADDON_TARGETS).toEqual(["chromium", "firefox"]);
        expect(addonZipName("chromium", "0.2.8")).toBe("subline-chromium-0.2.8.zip");
        expect(addonZipName("firefox", "0.2.8")).toBe("subline-firefox-0.2.8.zip");
        const buildWeb = readFileSync(join(INSTALLER_DIR, "scripts", "buildWeb.mjs"), "utf8");
        expect(buildWeb).toContain("`subline-${target}-${ADDON_VERSION}.zip`");
    });

    it("check the seed buildWeb.mjs checks for", () => {
        const buildWeb = readFileSync(join(INSTALLER_DIR, "scripts", "buildWeb.mjs"), "utf8");
        const seed = /export const ENABLED_SEED_NEEDLE = "([^"]+)";/.exec(buildWeb);
        expect(seed).not.toBeNull();
        expect(ADDON_BUNDLE_NEEDLES).toContain(seed![1]);
    });
});

describe("checking one add-on zip", () => {
    it.each(ADDON_TARGETS)("%s: a zip of this release passes", target => {
        expect(addonZipProblems(target, goodFacts(target), expectedFor(target))).toEqual([]);
    });

    it("the file list may come in any order", () => {
        const facts = { ...goodFacts("firefox"), files: [...filesFor("firefox")].reverse() };
        expect(addonZipProblems("firefox", facts, expectedFor("firefox"))).toEqual([]);
    });

    it("refuses an empty shell and a bloated zip, and a size that is not a number", () => {
        for (const bytes of [0, ADDON_ZIP_MIN_BYTES - 1, ADDON_ZIP_MAX_BYTES + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
            const problems = addonZipProblems("chromium", { ...goodFacts("chromium"), bytes }, expectedFor("chromium"));
            expect(problems.join("\n"), String(bytes)).toMatch(/bytes, outside/);
        }
        for (const bytes of [ADDON_ZIP_MIN_BYTES, ADDON_ZIP_MAX_BYTES]) {
            expect(addonZipProblems("chromium", { ...goodFacts("chromium"), bytes }, expectedFor("chromium"))).toEqual([]);
        }
    });

    it("refuses a missing file, naming it", () => {
        const facts = { ...goodFacts("chromium"), files: filesFor("chromium").filter(f => f !== "rules.json") };
        expect(addonZipProblems("chromium", facts, expectedFor("chromium"))).toEqual(["the chromium add-on zip is missing rules.json"]);
    });

    it("refuses a file that should not be there (upstream's packaging, a stray map)", () => {
        const facts = { ...goodFacts("firefox"), files: [...filesFor("firefox"), "dist/Vencord.js.map"] };
        expect(addonZipProblems("firefox", facts, expectedFor("firefox"))).toEqual(["the firefox add-on zip has files it should not: dist/Vencord.js.map"]);
    });

    it("refuses a zip with no manifest, or one that is not JSON", () => {
        expect(addonZipProblems("chromium", { ...goodFacts("chromium"), manifestJson: null }, expectedFor("chromium")))
            .toContain("the chromium add-on zip has no manifest.json");
        expect(addonZipProblems("chromium", { ...goodFacts("chromium"), manifestJson: "{ nope" }, expectedFor("chromium")))
            .toContain("the chromium add-on zip has a manifest.json that is not JSON");
    });

    it("refuses a manifest of another version, or with any other change", () => {
        const old = { ...goodFacts("chromium"), manifestJson: JSON.stringify(chromiumManifest("0.2.7")) };
        expect(addonZipProblems("chromium", old, expectedFor("chromium")).join("\n")).toMatch(/not the one webManifest\.mjs renders \(its version: 0\.2\.7\)/);
        const widened = { ...goodFacts("chromium"), manifestJson: JSON.stringify({ ...chromiumManifest(), permissions: ["tabs"] }) };
        expect(addonZipProblems("chromium", widened, expectedFor("chromium")).join("\n")).toMatch(/not the one webManifest\.mjs renders/);
        // The Firefox manifest in the Chromium zip.
        const crossed = { ...goodFacts("chromium"), manifestJson: JSON.stringify(firefoxManifest()) };
        expect(addonZipProblems("chromium", crossed, expectedFor("chromium"))).not.toEqual([]);
        expect(addonZipProblems("chromium", { ...goodFacts("chromium"), manifestJson: "null" }, expectedFor("chromium"))).not.toEqual([]);
    });

    it("refuses a zip built from another plugin build (a stale build/web)", () => {
        const stale = { ...goodFacts("firefox"), vencordJs: 'x;name:"VcTranslate";fedcba9876543210;e.plugins.VcTranslate.enabled=!0;' };
        expect(addonZipProblems("firefox", stale, expectedFor("firefox")).join("\n")).toMatch(/not built from this release's plugin \(build 0123456789abcdef\)/);
    });

    it("refuses when the expected build id is not a build id (an empty one would match anything)", () => {
        for (const buildId of ["", "x", "0123456789ABCDEF", "0123456789abcde"]) {
            expect(addonZipProblems("firefox", goodFacts("firefox"), { ...expectedFor("firefox"), buildId }).join("\n"), buildId)
                .toMatch(/not built from this release's plugin/);
        }
    });

    it("refuses a bundle without the plugin, or with the plugin off by default, or none at all", () => {
        for (const needle of ADDON_BUNDLE_NEEDLES) {
            const facts = { ...goodFacts("chromium"), vencordJs: goodFacts("chromium").vencordJs!.replace(needle, "") };
            expect(addonZipProblems("chromium", facts, expectedFor("chromium")), needle).toEqual([`the chromium add-on zip's dist/Vencord.js does not contain ${needle}`]);
        }
        expect(addonZipProblems("chromium", { ...goodFacts("chromium"), vencordJs: null }, expectedFor("chromium")))
            .toEqual(["the chromium add-on zip has no dist/Vencord.js"]);
    });

    it("lists every problem at once, so one release run names them all", () => {
        const facts: AddonZipFacts = { bytes: 10, files: [], manifestJson: null, vencordJs: null };
        expect(addonZipProblems("firefox", facts, expectedFor("firefox")).length).toBe(4);
    });
});

describe("reading a zip for the check", () => {
    const listing = "manifest.json\ndist/\ndist/Vencord.js\r\nicons/\nicons/icon-16.png\n\n";
    const fake = (files: Record<string, string>, opts: { listFails?: boolean } = {}) => ({
        size: () => 123_456,
        unzip: (args: readonly string[]) => {
            if (args[0] === "-Z1") { if (opts.listFails) throw new Error("not a zip"); return listing; }
            const text = files[args[2]!];
            if (text === undefined) throw new Error("caution: filename not matched");
            return text;
        }
    });

    it("lists files without folders or blank lines (and without a CR), and reads the two texts", () => {
        const facts = readAddonZipFacts("/x.zip", fake({ "manifest.json": "{}", "dist/Vencord.js": "v" }));
        expect(facts).toEqual({ bytes: 123_456, files: ["manifest.json", "dist/Vencord.js", "icons/icon-16.png"], manifestJson: "{}", vencordJs: "v" });
    });

    it("a text that cannot be read out is null, so the check names it", () => {
        const facts = readAddonZipFacts("/x.zip", fake({}));
        expect(facts.manifestJson).toBeNull();
        expect(facts.vencordJs).toBeNull();
    });

    it("a zip that cannot be listed throws (the release stops), and so does one that is not there", () => {
        expect(() => readAddonZipFacts("/x.zip", fake({}, { listFails: true }))).toThrow(/not a zip/);
        expect(() => readAddonZipFacts("/nowhere/subline-chromium-0.2.8.zip", ZIP_READER)).toThrow();
    });

    it("the file list is the six fixed files and the target's own", () => {
        expect(addonZipFiles(PACKAGED_FILES.firefox)).toEqual(filesFor("firefox"));
        expect(addonZipFiles(PACKAGED_FILES.chromium)).toEqual(filesFor("chromium"));
        expect(PACKAGED_FILES.chromium).toContain("rules.json");
    });
});

describe("the add-on's version", () => {
    it("must be the app's", () => {
        expect(addonVersionProblem("0.2.8", "0.2.8")).toBeNull();
        expect(addonVersionProblem("0.2.7", "0.2.8")).toMatch(/add-on is version 0\.2\.7 but the app is 0\.2\.8/);
        const app = JSON.parse(readFileSync(join(INSTALLER_DIR, "package.json"), "utf8")).version;
        expect(addonVersionProblem(ADDON_VERSION, app)).toBeNull();
    });
});

describe("release.mjs builds and checks the add-on (spec 0.2.8, Browser add-on 5)", () => {
    it("builds both zips right after the mod, before the tests, so the zip tests check the zips that ship", () => {
        const mod = MAIN.indexOf('sh("pnpm", ["build:mod"])');
        const web = MAIN.indexOf('sh("pnpm", ["build:web"])');
        expect(mod).toBeGreaterThan(-1);
        expect(web).toBeGreaterThan(mod);
        expect(web).toBeLessThan(MAIN.indexOf('sh("pnpm", ["test"])'));
    });

    it("checks the add-on version against the app before building anything", () => {
        const check = MAIN.indexOf("const addonProblem = addonVersionProblem(ADDON_VERSION, version);");
        expect(check).toBeGreaterThan(-1);
        const stop = MAIN.indexOf("if (addonProblem !== null) fail(addonProblem);");
        expect(stop).toBeGreaterThan(check);
        expect(stop).toBeLessThan(MAIN.indexOf('sh("pnpm", ["build:mod"])'));
    });

    it("checks both zips with checkAddonZips against this release's build id, after the bundle identity, and stops on any problem", () => {
        const check = MAIN.indexOf("checkAddonZips(WEB_DIR, ADDON_VERSION, identity.buildId, ZIP_READER, ADDON_EXPECTED)");
        expect(check).toBeGreaterThan(MAIN.indexOf("assertBundleIdentity("));
        // A refusal (thrown) stops the release with its words.
        const around = MAIN.slice(MAIN.lastIndexOf("try {", check), MAIN.indexOf("}", MAIN.indexOf("catch", check)) + 1);
        expect(around).toMatch(/catch \(error\) \{\s*fail\(/);
        const expected = jsCode(RELEASE.slice(RELEASE.indexOf("const ADDON_EXPECTED"), RELEASE.indexOf("async function main()")));
        expect(expected).toContain("manifest: target === \"chromium\" ? chromiumManifest() : firefoxManifest()");
        expect(expected).toContain("files: addonZipFiles(PACKAGED_FILES[target])");
        // Read from the archive itself, with unzip.
        expect(jsCode(RELEASE)).toContain('unzip: args => execFileSync("unzip", [...args]');
    });

    it("puts the released zips in release/ after it is cleared and before the checksums, which cover every .zip", () => {
        const cleared = MAIN.indexOf("rmSync(OUT_DIR, { recursive: true, force: true })");
        const copy = MAIN.indexOf("placeAddonZips(WEB_DIR, OUT_DIR, ADDON_VERSION, copyFileSync, !options.noAddon)");
        expect(cleared).toBeGreaterThan(-1);
        expect(copy).toBeGreaterThan(cleared);
        expect(copy).toBeLessThan(MAIN.indexOf("renderChecksums(distributables)"));
        const filter = /\.filter\(name => (\/[^/]+\/)\.test\(name\)\)/.exec(MAIN);
        expect(filter).not.toBeNull();
        const re = new Function(`return ${filter![1]}`)() as RegExp;
        for (const target of ADDON_TARGETS) expect(re.test(addonZipName(target, ADDON_VERSION))).toBe(true);
    });

    it("--no-addon is the only way to leave the zips out, and it is documented", () => {
        expect(jsCode(RELEASE)).toContain('noAddon: has("--no-addon")');
        expect(RELEASE).toContain("pnpm release --win --no-addon");
    });

    it("a step that is commented out no longer counts as there", () => {
        const commented = jsCode(MAIN.replace("    try {\n        for (const line of checkAddonZips(", "    // try {\n        // for (const line of checkAddonZips("));
        expect(commented).not.toContain("for (const line of checkAddonZips(");
        // URLs in strings survive.
        expect(jsCode('const u = "https://example.com/x"; // gone')).toBe('const u = "https://example.com/x"; ');
    });
});

describe("checking and placing the zips (what release.mjs runs)", () => {
    const expectedOf = (target: "chromium" | "firefox") => ({ manifest: expectedFor(target).manifest, files: expectedFor(target).files });
    const fakeReader = (facts: Partial<Record<"chromium" | "firefox", AddonZipFacts | "unreadable">>) => {
        const read: string[] = [];
        const factsOf = (zip: string) => {
            const target = zip.includes("chromium") ? "chromium" : "firefox";
            const f = facts[target] ?? goodFacts(target);
            if (f === "unreadable") throw new Error("unzip: cannot find zipfile");
            return f;
        };
        return {
            read,
            reader: {
                size: (zip: string) => { read.push(zip); const f = factsOf(zip); return f.bytes; },
                unzip: (args: readonly string[]) => {
                    const zip = args[0] === "-Z1" ? args[1]! : args[1]!;
                    const f = factsOf(zip);
                    if (args[0] === "-Z1") return f.files.join("\n") + "\n";
                    const text = args[2] === "manifest.json" ? f.manifestJson : f.vencordJs;
                    if (text === null) throw new Error("not in the zip");
                    return text;
                }
            }
        };
    };

    it("reads both zips from the web build folder, by their release names, and says each", () => {
        const { reader, read } = fakeReader({});
        const lines = checkAddonZips("/w", "0.2.8", BUILD_ID, reader, expectedOf);
        expect(read).toEqual([join("/w", "subline-chromium-0.2.8.zip"), join("/w", "subline-firefox-0.2.8.zip")]);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain("subline-chromium-0.2.8.zip");
        expect(lines[0]).toContain(`build ${BUILD_ID}`);
        expect(lines[1]).toContain("subline-firefox-0.2.8.zip");
    });

    it("refuses a zip of another build, naming it", () => {
        const stale = { ...goodFacts("firefox"), vencordJs: goodFacts("firefox").vencordJs!.replace(BUILD_ID, "fedcba9876543210") };
        const { reader } = fakeReader({ firefox: stale });
        expect(() => checkAddonZips("/w", "0.2.8", BUILD_ID, reader, expectedOf)).toThrow(/firefox add-on zip was not built from this release's plugin/);
    });

    it("refuses a zip that cannot be read, and tells how to make it", () => {
        const { reader } = fakeReader({ chromium: "unreadable" });
        expect(() => checkAddonZips("/w", "0.2.8", BUILD_ID, reader, expectedOf)).toThrow(/the chromium add-on zip .*subline-chromium-0\.2\.8\.zip cannot be read \(unzip: cannot find zipfile\)\. Run pnpm build:web\./);
    });

    it("names every problem of a bad zip at once", () => {
        const bad = { ...goodFacts("chromium"), manifestJson: null, files: goodFacts("chromium").files.filter(f => f !== "LICENSE") };
        const { reader } = fakeReader({ chromium: bad });
        let message = "";
        try {
            checkAddonZips("/w", "0.2.8", BUILD_ID, reader, expectedOf);
        } catch (error) {
            message = (error as Error).message;
        }
        expect(message).toContain("is missing LICENSE");
        expect(message).toContain("has no manifest.json");
    });

    it("an empty build id matches nothing", () => {
        const { reader } = fakeReader({});
        expect(() => checkAddonZips("/w", "0.2.8", "", reader, expectedOf)).toThrow(/not built from this release's plugin/);
    });

    it("copies only the released zip (Chromium) into release/, under the same name; the held-back Firefox zip never", () => {
        const copies: Array<[string, string]> = [];
        const placed = placeAddonZips("/w", "/out", "0.2.8", (from, to) => { copies.push([from, to]); }, true);
        expect(copies).toEqual([
            [join("/w", "subline-chromium-0.2.8.zip"), join("/out", "subline-chromium-0.2.8.zip")]
        ]);
        expect(placed).toEqual(["subline-chromium-0.2.8.zip"]);
        expect(JSON.stringify(copies)).not.toContain("firefox");
    });

    it("releases Chromium only, while both targets are still built and checked", () => {
        expect(RELEASED_ADDON_TARGETS).toEqual(["chromium"]);
        for (const target of RELEASED_ADDON_TARGETS) expect(ADDON_TARGETS).toContain(target);
        const { reader, read } = fakeReader({});
        checkAddonZips("/w", "0.2.8", BUILD_ID, reader, expectedOf);
        expect(read).toContain(join("/w", "subline-firefox-0.2.8.zip"));
    });

    it("--no-addon copies nothing, so neither SHA256SUMS nor the release carries a zip", () => {
        const copies: unknown[] = [];
        expect(placeAddonZips("/w", "/out", "0.2.8", (...args) => { copies.push(args); }, false)).toEqual([]);
        expect(copies).toEqual([]);
    });

    it("a copy that fails stops the release (the error is not swallowed)", () => {
        expect(() => placeAddonZips("/w", "/out", "0.2.8", () => { throw new Error("ENOENT"); }, true)).toThrow("ENOENT");
    });
});

describe("publish-release.sh attaches the released zips to the GitHub release, unless --no-addon", () => {
    const assets = (noAddon: "0" | "1") => execFileSync("bash", ["-c", `set -euo pipefail; . "$1"; release_assets 0.2.8 0123456789abcdef "$2"`, "_", ASSETS_SH, noAddon], { encoding: "utf8" }).trim().split("\n");
    const sumsListsAddon = (sums: string) => spawnSync("bash", ["-c", `. "$1"; sums_list_addon "$2"`, "_", ASSETS_SH, sums]).status === 0;
    const sumsFile = (lines: string[]) => {
        const dir = mkdtempSync(join(tmpdir(), "sums-"));
        const file = join(dir, "SHA256SUMS");
        writeFileSync(file, lines.join("\n") + "\n");
        return file;
    };

    it("lists the six app files and the Chromium zip by default, never the held-back Firefox zip", () => {
        expect(assets("0")).toEqual([
            "subline-release.json", "SHA256SUMS", "Subline-0.2.8-arm64.dmg", "Subline-0.2.8-x64.dmg", "Subline-Setup-0.2.8.exe",
            "subline-mod-0123456789abcdef.zip", "subline-chromium-0.2.8.zip"
        ]);
        expect(assets("0").join(" ")).not.toContain("firefox");
    });

    it("releaseAssets.sh releases the same add-on targets as addonRelease.ts, in the same order", () => {
        const shTargets = execFileSync("bash", ["-c", `. "$1"; printf '%s\\n' $RELEASED_ADDON_TARGETS`, "_", ASSETS_SH], { encoding: "utf8" }).trim().split("\n");
        expect(shTargets).toEqual([...RELEASED_ADDON_TARGETS]);
        const zips = assets("0").filter(name => /^subline-(chromium|firefox)-/.test(name));
        expect(zips).toEqual(RELEASED_ADDON_TARGETS.map(target => addonZipName(target, "0.2.8")));
    });

    it("--no-addon lists the six app files only", () => {
        const list = assets("1");
        expect(list).toEqual(assets("0").slice(0, 6));
        expect(list.join(" ")).not.toMatch(/chromium|firefox/);
    });

    it("tells whether SHA256SUMS lists an add-on zip", () => {
        expect(sumsListsAddon(sumsFile(["aa  Subline-0.2.8-arm64.dmg", "bb  subline-chromium-0.2.8.zip"]))).toBe(true);
        expect(sumsListsAddon(sumsFile(["aa  Subline-0.2.8-arm64.dmg", "bb  subline-firefox-0.2.8.zip"]))).toBe(true);
        expect(sumsListsAddon(sumsFile(["aa  Subline-0.2.8-arm64.dmg", "cc  subline-mod-0123456789abcdef.zip"]))).toBe(false);
    });

    it("takes the list from releaseAssets.sh, so the checks, the sums and the upload all use it", () => {
        expect(PUBLISH).toContain('. "$DEV/scripts/releaseAssets.sh"');
        expect(PUBLISH).toContain('done < <(release_assets "$VERSION" "$BUILD" "$NO_ADDON")');
        expect(PUBLISH).not.toMatch(/ASSETS=\([^)]*subline-chromium/);
        expect(PUBLISH).toContain('for a in "${ASSETS[@]}"; do [ -f "$REL/$a" ] || stop');
        expect(PUBLISH).toContain("shasum -a 256 -c SHA256SUMS");
        expect(PUBLISH).toMatch(/gh release create[^\n]*\n[^\n]*"\$\{ASSETS\[@\]\}"/);
        expect(PUBLISH).toContain('gh release upload "$TAG" -R $NEW/subline --clobber "${ASSETS[@]}"');
    });

    it("--no-addon stops when SHA256SUMS still lists a zip (a release built with the add-on)", () => {
        expect(PUBLISH).toMatch(/--no-addon\) NO_ADDON=1;;/);
        expect(PUBLISH).toMatch(/if \[ "\$NO_ADDON" = 1 \] && sums_list_addon "\$REL\/SHA256SUMS"; then stop /);
        // Checked before anything is published: before the switch to the
        // release account, the source push (== 1.) and the GitHub release.
        const guard = PUBLISH.search(/if \[ "\$NO_ADDON" = 1 \] && sums_list_addon/);
        expect(guard).toBeGreaterThan(-1);
        expect(guard).toBeLessThan(PUBLISH.indexOf("gh auth switch -h github.com -u $NEW"));
        expect(guard).toBeLessThan(PUBLISH.indexOf("== 1."));
        expect(guard).toBeLessThan(PUBLISH.indexOf("gh release create"));
        // An unknown option stops before anything runs.
        expect(PUBLISH).toMatch(/\*\) stop "unknown option/);
    });

    it("never runs the release with an option it does not know (runs the real script's option loop)", () => {
        const loop = PUBLISH_TEXT.slice(PUBLISH_TEXT.indexOf("NO_ADDON=0"), PUBLISH_TEXT.indexOf("done", PUBLISH_TEXT.indexOf("NO_ADDON=0")) + 4);
        const run = (...args: string[]) => spawnSync("bash", ["-c", `set -euo pipefail; stop() { echo "STOP: $*"; exit 1; }; ${loop}; echo "NO_ADDON=$NO_ADDON"`, "_", ...args], { encoding: "utf8" });
        expect(run().stdout.trim()).toBe("NO_ADDON=0");
        expect(run("--no-addon").stdout.trim()).toBe("NO_ADDON=1");
        const bad = run("--no-adon");
        expect(bad.status).toBe(1);
        expect(bad.stdout).toContain("STOP: unknown option --no-adon");
    });

    it("names the version the zips carry: the stamp's version is the add-on's", () => {
        // VERSION in publish-release.sh is the stamp's (root package.json).
        const root = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
        expect(ADDON_VERSION).toBe(root);
    });

    it("never submits to a store: store submission is the owner's", () => {
        for (const text of [PUBLISH_TEXT, RELEASE, readFileSync(ASSETS_SH, "utf8")]) {
            expect(text).not.toMatch(/chromewebstore\.googleapis|addons\.mozilla\.org\/api|web-ext sign|chrome-webstore-upload/);
        }
    });
});

const WEB_ZIP = (target: "chromium" | "firefox") => join(INSTALLER_DIR, "build", "web", addonZipName(target, ADDON_VERSION));
const STAMP_ID = /BUILD_ID = "([0-9a-f]+)"/.exec(readFileSync(join(ROOT, "src", "userplugins", "vcTranslate", "buildStamp.ts"), "utf8"))![1]!;

describe.skipIf(!ADDON_TARGETS.every(t => existsSync(WEB_ZIP(t))))("the built zips pass the release check", () => {
    const unzip = (args: string[]) => {
        const r = spawnSync("unzip", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
        return r.status === 0 ? r.stdout : null;
    };
    it.each(ADDON_TARGETS)("%s", target => {
        const facts = readAddonZipFacts(WEB_ZIP(target), ZIP_READER);
        expect(addonZipProblems(target, facts, { ...expectedFor(target), buildId: STAMP_ID })).toEqual([]);
        // And the reader agrees with unzip's own listing.
        expect([...facts.files].sort()).toEqual((unzip(["-Z1", WEB_ZIP(target)]) ?? "").split("\n").filter(l => l !== "" && !l.endsWith("/")).sort());
    });

    it("a zip of another build is refused by the same check", () => {
        const facts = readAddonZipFacts(WEB_ZIP("chromium"), ZIP_READER);
        expect(addonZipProblems("chromium", facts, { ...expectedFor("chromium"), buildId: "fedcba9876543210" }).join("\n")).toMatch(/not built from this release's plugin/);
    });
});
