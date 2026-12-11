/**
 * THE PUBLIC SOURCE EXPORT (subline-page/vctranslate), besides the plugin
 * itself (src/userplugins/vcTranslate, without its tests): every file the
 * desktop build (installer/scripts/buildMod.mjs) and the browser add-on build
 * (installer/scripts/buildWeb.mjs) read from this repository. That is the
 * GPL corresponding source of both, and what a store reviewer rebuilds the
 * add-on from (docs/BROWSER-ADDON.md, SUBLINE-SOURCE.txt).
 *
 * scripts/publish-release.sh copies `node scripts/sourceExport.mjs`'s output.
 * installer/tests/sourceExport.test.ts follows every import of the two builds
 * and fails when one of them reaches a file this list leaves out.
 */
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** The add-on's own files: the background, the router, the page bridge, the rules, the icons. */
export const BROWSER_DIR = "installer/packaging/browser";

export const SOURCE_EXPORT_FILES = [
    "installer/packaging/branding/sublineTab.tsx",
    "installer/scripts/bootGuard.d.mts",
    "installer/scripts/bootGuard.mjs",
    "installer/scripts/buildMod.mjs",
    "installer/scripts/buildWeb.mjs",
    "installer/scripts/vencordRewrites.d.mts",
    "installer/scripts/vencordRewrites.mjs",
    "installer/scripts/vencordSource.mjs",
    "installer/scripts/webManifest.d.mts",
    "installer/scripts/webManifest.mjs",
    "installer/src/bundle/spec.ts",
    "installer/vencord.pin.json",
    "package.json",
    "scripts/stampBuild.mjs"
];

function filesUnder(dir, out = []) {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const path = `${dir}/${entry.name}`;
        if (entry.isDirectory()) filesUnder(path, out);
        else if (entry.name !== ".DS_Store") out.push(path);
    }
    return out;
}

/** Every exported file outside the plugin, repository-relative, sorted. */
export function sourceExportFiles() {
    return [...SOURCE_EXPORT_FILES, ...filesUnder(BROWSER_DIR)].sort();
}

if (process.argv[1] && relative(process.argv[1], fileURLToPath(import.meta.url)) === "") {
    for (const f of sourceExportFiles()) console.log(f);
}
