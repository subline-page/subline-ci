#!/usr/bin/env node
/**
 * A MOD-ONLY release (a patch fix, .github/workflows/patch-fix.yml): the
 * Discord-side bundle, its manifest for the update feed, nothing else. No app
 * rebuild, no signing, no notarization: the feed replaces only the mod, and
 * the app files of the release before are carried into the new release by
 * the publish run (scripts/publish-hotfix.sh), so the site's download
 * buttons keep working.
 *
 *   node installer/scripts/modRelease.mjs --out DIR [--restart-for "canary-512345 ptb-512300"] [--base-feed FILE]
 *
 * --restart-for: the Discord channels whose running Subline is broken without
 * this build (patch-fix.yml passes the patch check's failing builds). Those
 * users, and only those, are asked to restart (quiet updates, restartFor in
 * src/userplugins/vcTranslate/restartFor.ts); everyone else loads it at their next Discord start.
 * The entries of the live release are always carried (restartForRelease.mjs);
 * --base-feed reads them from a file instead of the live feed.
 *
 * Run after `node scripts/stampBuild.mjs` and `node installer/scripts/buildMod.mjs`
 * on the commit to release. Writes DIR/subline-mod-<build>.zip and
 * DIR/subline-release.json, the same two files `pnpm release` makes, and
 * refuses when the build on disk is not this commit's stamp or the two
 * package.json versions differ.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { RELEASE_FEED_URL, RELEASE_REPOSITORY } from "../src/helper/feed.ts";
import {
    buildReleaseManifest, digestFile, modArtifactName, parseRepository, RELEASE_MANIFEST_ASSET_NAME, releaseFeedUrl, releaseTagFor, renderReleaseManifest
} from "../packaging/manifest.ts";
import { computeStamp } from "../../scripts/stampBuild.mjs";
import { stampRestartFor, withRestartFor } from "./restartForRelease.mjs";

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = dirname(INSTALLER_DIR);
const MOD_DIR = join(INSTALLER_DIR, "build", "mod");

function fail(message) {
    console.error(`modRelease: ${message}`);
    process.exit(1);
}

const argv = process.argv.slice(2);
const outArg = argv[argv.indexOf("--out") + 1];
if (!argv.includes("--out") || !outArg) fail("usage: modRelease.mjs --out DIR");
const out = resolve(outArg);
const optionValue = flag => {
    const i = argv.indexOf(flag);
    if (i === -1) return null;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) fail(`${flag} needs a value`);
    return v;
};
const restartForText = optionValue("--restart-for") ?? "";
const baseFeedPath = optionValue("--base-feed");

const rootVersion = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version;
const installerVersion = JSON.parse(readFileSync(join(INSTALLER_DIR, "package.json"), "utf8")).version;
if (rootVersion !== installerVersion) fail(`package.json is ${rootVersion} but installer/package.json is ${installerVersion}`);

const stamp = computeStamp();
if (stamp.version !== rootVersion) fail(`the stamp is ${stamp.version}, package.json ${rootVersion}`);
const onDisk = /BUILD_ID = "([0-9a-f]+)"/.exec(readFileSync(join(REPO_ROOT, "src", "userplugins", "vcTranslate", "buildStamp.ts"), "utf8"))?.[1];
if (onDisk !== stamp.buildId) fail(`buildStamp.ts is ${onDisk ?? "unreadable"}, the sources are ${stamp.buildId}: run node scripts/stampBuild.mjs, then buildMod`);
if (!existsSync(MOD_DIR)) fail(`no mod build at ${MOD_DIR}: run node installer/scripts/buildMod.mjs`);
let built = "";
try { built = execFileSync("grep", ["-r", "-l", "-F", stamp.buildId, MOD_DIR], { encoding: "utf8" }).trim(); } catch { /* no match: grep exits 1 */ }
if (!built) fail(`the mod build in ${MOD_DIR} is not build ${stamp.buildId}: run buildMod again`);

const repository = parseRepository(RELEASE_REPOSITORY);
if (releaseFeedUrl(repository) !== RELEASE_FEED_URL) fail("feed.ts and manifest.ts disagree on the feed URL");
const tag = releaseTagFor(stamp.version);

// Before the zip: the field goes into mod/subline-mod.json inside it.
let restartFor;
try {
    restartFor = await stampRestartFor({ modDir: MOD_DIR, version: stamp.version, channelsText: restartForText, baseFeedPath, feedUrl: RELEASE_FEED_URL, log: m => console.log(m) });
} catch (error) {
    fail(`restartFor: ${error?.message ?? error}`);
}

mkdirSync(out, { recursive: true });
const zip = join(out, modArtifactName(stamp.buildId));
rmSync(zip, { force: true });
// Everything under one mod/ directory, as `ditto --keepParent` makes it (the helper's findBundleRoot).
execFileSync("zip", ["-X", "-r", "-q", zip, "mod"], { cwd: dirname(MOD_DIR) });
// The feed key is added here, not by buildReleaseManifest: packaging/ is an
// app input, and this must ship in a mod-only release.
const manifest = withRestartFor(buildReleaseManifest({
    repository, tag, buildId: stamp.buildId, pluginVersion: stamp.version, artifact: digestFile(zip), publishedAt: new Date().toISOString()
}), restartFor);
writeFileSync(join(out, RELEASE_MANIFEST_ASSET_NAME), renderReleaseManifest(manifest), "utf8");
console.log(`Subline ${stamp.version}, build ${stamp.buildId}: ${zip}, ${manifest.artifact.url}`);
