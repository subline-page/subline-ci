/**
 * The browser add-on in a release (spec 0.2.8, Browser add-on 4 and 5).
 *
 * `pnpm release` builds both store zips (`pnpm build:web`) and checks each
 * one here. Only the released ones (RELEASED_ADDON_TARGETS) go into release/
 * beside the app, so SHA256SUMS covers them and scripts/publish-release.sh
 * attaches them to the GitHub release. The owner submits the same files to
 * the stores the day the release is built (docs/RELEASING.md). Nothing here
 * uploads anything.
 *
 * WHY CHECK THE ZIPS AND NOT ONLY THE FOLDERS. The zip is what a store
 * reviews and installs. A zip from an earlier build left in build/web, or a
 * packing step that dropped a file, would pass any check of the folders.
 * So the check reads the archive itself: its file list, its manifest and the
 * Vencord bundle inside it, which must carry THIS release's plugin build.
 *
 * Pure: the release script reads the archive (unzip) and passes the facts in,
 * so the suite tests every refusal without a build.
 */

import { join } from "node:path";

/** The two add-on packages, in the order they are built and listed. */
export const ADDON_TARGETS = ["chromium", "firefox"] as const;
export type AddonTarget = typeof ADDON_TARGETS[number];

/**
 * The add-on packages a release CARRIES: placed in release/, in SHA256SUMS,
 * attached to the GitHub release. Chromium only: the Firefox add-on is held
 * back (owner, 2026-10-16; docs/BACKLOG.md). It is still built and checked,
 * so it stays ready. RELEASED_ADDON_TARGETS in scripts/releaseAssets.sh must
 * list the same targets (a test keeps them equal).
 */
export const RELEASED_ADDON_TARGETS: readonly AddonTarget[] = ["chromium"];

/** The store zip's file name, as buildWeb.mjs writes it and the GitHub release carries it. */
export function addonZipName(target: AddonTarget, version: string): string {
    return `subline-${target}-${version}.zip`;
}

/**
 * Bounds on a zip's size: Vencord's web build and the plugin. Smaller is an
 * empty shell; larger is a stray dependency. The same bounds as the
 * built-zip tests (tests/webAddon.test.ts).
 */
export const ADDON_ZIP_MIN_BYTES = 100_000;
export const ADDON_ZIP_MAX_BYTES = 2_000_000;

/**
 * What Vencord's bundle in the zip must contain, besides the build id:
 * the plugin, and the web settings seed that turns it on by default
 * (buildWeb.mjs ENABLED_SEED_NEEDLE, as esbuild minifies it).
 */
export const ADDON_BUNDLE_NEEDLES = ['name:"VcTranslate"', ".plugins.VcTranslate.enabled=!0"] as const;

/** What the release script read from one zip. A null text: the file is not in the zip. */
export interface AddonZipFacts {
    bytes: number;
    files: readonly string[];
    manifestJson: string | null;
    vencordJs: string | null;
}

export interface AddonZipExpected {
    /** The manifest webManifest.mjs renders for this target. */
    manifest: unknown;
    /** Every file the zip holds, folders left out. */
    files: readonly string[];
    /** The plugin build this release ships (the mod's build id). */
    buildId: string;
}

/** Every reason this zip must not ship, or none. */
export function addonZipProblems(target: AddonTarget, facts: AddonZipFacts, expected: AddonZipExpected): string[] {
    const problems: string[] = [];
    const name = `the ${target} add-on zip`;
    if (!Number.isFinite(facts.bytes) || facts.bytes < ADDON_ZIP_MIN_BYTES || facts.bytes > ADDON_ZIP_MAX_BYTES) {
        problems.push(`${name} is ${facts.bytes} bytes, outside ${ADDON_ZIP_MIN_BYTES} to ${ADDON_ZIP_MAX_BYTES}`);
    }
    const have = [...facts.files].sort();
    const want = [...expected.files].sort();
    const missing = want.filter(f => !have.includes(f));
    const extra = have.filter(f => !want.includes(f));
    if (missing.length > 0) problems.push(`${name} is missing ${missing.join(", ")}`);
    if (extra.length > 0) problems.push(`${name} has files it should not: ${extra.join(", ")}`);
    if (facts.manifestJson === null) {
        problems.push(`${name} has no manifest.json`);
    } else {
        let manifest: unknown;
        try {
            manifest = JSON.parse(facts.manifestJson);
        } catch {
            manifest = undefined;
            problems.push(`${name} has a manifest.json that is not JSON`);
        }
        if (manifest !== undefined && JSON.stringify(manifest) !== JSON.stringify(expected.manifest)) {
            const version = (manifest as { version?: unknown } | null)?.version;
            problems.push(`${name}'s manifest is not the one webManifest.mjs renders (its version: ${String(version)})`);
        }
    }
    if (facts.vencordJs === null) {
        problems.push(`${name} has no dist/Vencord.js`);
    } else {
        if (!/^[0-9a-f]{16}$/.test(expected.buildId) || !facts.vencordJs.includes(expected.buildId)) {
            problems.push(`${name} was not built from this release's plugin (build ${expected.buildId}). Run pnpm build:web again.`);
        }
        for (const needle of ADDON_BUNDLE_NEEDLES) {
            if (!facts.vencordJs.includes(needle)) problems.push(`${name}'s dist/Vencord.js does not contain ${needle}`);
        }
    }
    return problems;
}

/**
 * The add-on ships as the same version as the app (webManifest.mjs
 * ADDON_VERSION is set by hand, like package.json). Null when they agree.
 */
export function addonVersionProblem(addonVersion: string, appVersion: string): string | null {
    return addonVersion === appVersion
        ? null
        : `the add-on is version ${addonVersion} but the app is ${appVersion}. Set ADDON_VERSION in scripts/webManifest.mjs.`;
}

/** How the release script reads a zip: its size, and `unzip` run with these arguments (throws on failure). */
export interface ZipReader {
    size(path: string): number;
    unzip(args: readonly string[]): string;
}

/**
 * The facts addonZipProblems checks, read from the archive itself: its file
 * list (`unzip -Z1`, folders left out), its manifest and Vencord's bundle
 * (`unzip -p`). A file that cannot be read out is null, so the check names
 * it. Throws when the zip itself cannot be read: there is nothing to check.
 */
export function readAddonZipFacts(zip: string, reader: ZipReader): AddonZipFacts {
    const bytes = reader.size(zip);
    const files = reader.unzip(["-Z1", zip]).split("\n").map(line => line.replace(/\r$/, "")).filter(line => line !== "" && !line.endsWith("/"));
    const text = (file: string): string | null => {
        try {
            return reader.unzip(["-p", zip, file]);
        } catch {
            return null;
        }
    };
    return { bytes, files, manifestJson: text("manifest.json"), vencordJs: text("dist/Vencord.js") };
}

/** Every file a target's zip holds: the manifest, the notices, Vencord's build and the add-on's own files. */
export function addonZipFiles(packaged: readonly string[]): string[] {
    return ["manifest.json", "LICENSE", "SUBLINE-SOURCE.txt", "dist/Vencord.js", "dist/Vencord.css", "dist/Vencord.js.LEGAL.txt", ...packaged];
}

/** What a target's zip must hold, apart from the build id: its manifest and its file list. */
export type AddonExpectedOf = (target: AddonTarget) => Omit<AddonZipExpected, "buildId">;

/**
 * THE RELEASE'S ADD-ON CHECK (release.mjs runs exactly this). Both store
 * zips, read from `webDir` by their release names, each checked from the
 * archive against this release's plugin build. Returns one line to say per
 * zip. Throws on the first zip that cannot be read or has any problem, with
 * every problem of that zip in the message: the release stops there.
 */
export function checkAddonZips(webDir: string, version: string, buildId: string, reader: ZipReader, expectedOf: AddonExpectedOf): string[] {
    const lines: string[] = [];
    for (const target of ADDON_TARGETS) {
        const zip = join(webDir, addonZipName(target, version));
        let facts: AddonZipFacts;
        try {
            facts = readAddonZipFacts(zip, reader);
        } catch (error) {
            throw new Error(`the ${target} add-on zip ${zip} cannot be read (${String((error as Error | undefined)?.message ?? error).split("\n")[0]}). Run pnpm build:web.`);
        }
        const problems = addonZipProblems(target, facts, { ...expectedOf(target), buildId });
        if (problems.length > 0) throw new Error(problems.join("\n  "));
        lines.push(`   ${addonZipName(target, version)}  ${(facts.bytes / 1024 / 1024).toFixed(2)} MB, build ${buildId}`);
    }
    return lines;
}

/**
 * Put the released zips (RELEASED_ADDON_TARGETS) in release/ (`outDir`)
 * under their release names, so SHA256SUMS covers them and
 * publish-release.sh attaches them. A held-back target is never copied. With
 * `include` false (`pnpm release --no-addon`: the add-on did not pass its
 * side-by-side test) nothing is copied, and the release carries no zip.
 * Returns the names placed. A failed copy throws: the release stops.
 */
export function placeAddonZips(webDir: string, outDir: string, version: string, copy: (from: string, to: string) => void, include: boolean): string[] {
    if (!include) return [];
    const placed: string[] = [];
    for (const target of RELEASED_ADDON_TARGETS) {
        const name = addonZipName(target, version);
        copy(join(webDir, name), join(outDir, name));
        placed.push(name);
    }
    return placed;
}
