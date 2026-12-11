#!/usr/bin/env node
/**
 * Clean checkout → signed, notarized, stapled artefacts + the release manifest.
 * One command.
 *
 *     pnpm release              macOS only, signed and notarized
 *     pnpm release --win        add the (unsigned) Windows installer
 *     pnpm release --dry-run    everything except the two signing steps
 *     pnpm release --skip-patch-check   skip the live Discord patch check (offline only)
 *     pnpm release --win --no-addon     leave the browser add-on zips out of release/
 *                                       (the add-on failed its side-by-side test)
 *
 * ---------------------------------------------------------------------------
 * THE STEPS THAT NEED THE USER'S CREDENTIALS ARE MARKED, AND ONLY THOSE
 * ---------------------------------------------------------------------------
 *
 * Two of the steps touch a credential, and both read it from the
 * environment at the moment it is used:
 *
 *   [SIGNING]      step 6 — electron-builder signs with the Developer ID
 *                  certificate in the login keychain (or CSC_LINK/CSC_KEY_PASSWORD)
 *   [NOTARIZING]   step 6's afterSign hook and step 9 — `xcrun notarytool`, using
 *                  APPLE_KEYCHAIN_PROFILE (recommended) or an API key or an
 *                  app-specific password
 *
 * Nothing is written into the repository, nothing is cached, and no credential
 * appears in any file this script produces. `docs/RELEASING.md` names every
 * variable and the one-off commands that create them.
 *
 * ---------------------------------------------------------------------------
 * WHY THE PREFLIGHT IS NOT OPTIONAL
 * ---------------------------------------------------------------------------
 *
 * A release is the one artefact nobody can re-run. Everything this script checks
 * before it builds is something that has already gone wrong in this project:
 *
 *   · a dirty tree     — the build id is a digest of the plugin's SOURCES, so an
 *                        uncommitted edit produces a release whose id names a tree
 *                        that exists on exactly one laptop.
 *   · a stale stamp    — same failure, one step earlier.
 *   · a stale bundle   — `build/mod` is gitignored and outlives branch switches;
 *                        `packaging/hooks.mjs` explains what shipping one does.
 *   · a red suite      — obvious, and still worth the ninety seconds.
 *   · a placeholder    — the Automatic product id still "pdt_AUTOMATIC_" + "PENDING"
 *                        anywhere shipped (scripts/placeholder.mjs). Such a build
 *                        sells nothing. SUBLINE_ALLOW_PLACEHOLDER=1 is for dogfood.
 *   · a stale patch    — a Vencord or Subline webpack patch that no longer applies
 *                        to Discord's live bundle (scripts/checkPatches.mjs, run
 *                        after build:mod on Stable, PTB and Canary). Stable must
 *                        pass; PTB or Canary failing prints a loud warning box
 *                        and does not block (patchGate.mjs). --skip-patch-check
 *                        exists for an offline build; never for a real release.
 *
 * ---------------------------------------------------------------------------
 * THE BROWSER ADD-ON (0.2.8)
 * ---------------------------------------------------------------------------
 *
 * `pnpm build:web` runs right after the mod, from the same pinned Vencord and
 * the same plugin, so the add-on tests check the zips that ship. Each zip is
 * then checked from the archive itself (packaging/addonRelease.ts) against
 * this release's build id. Only the released ones (RELEASED_ADDON_TARGETS:
 * Chromium; the Firefox add-on is held back, docs/BACKLOG.md) go into
 * release/ beside the app: in SHA256SUMS, and attached to the GitHub release
 * by publish-release.sh. The owner submits the same file to the store
 * (docs/RELEASING.md).
 * `--no-addon` keeps them out of release/ (and so out of SHA256SUMS and the
 * GitHub release) when the add-on did not pass its side-by-side test (0.2.8
 * spec decision 1); publish-release.sh --no-addon then publishes without them.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT DOES NOT DO
 * ---------------------------------------------------------------------------
 *
 * **It does not publish.** The last thing it prints is the `gh release create`
 * command, with every artefact listed, for a human to run. Publishing is the
 * step that cannot be undone — a release URL that has been fetched once is in
 * somebody's cache forever — and it is the one that should require a person to
 * read what they are about to hand out.
 */

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { computeStamp } from "../../scripts/stampBuild.mjs";
import { ALLOW_ENV, findPlaceholders, placeholderAllowed, placeholderMessage } from "./placeholder.mjs";
import { patchGate, warningBox } from "./patchGate.mjs";
import { inspectBundleDir } from "../src/bundle/spec.ts";
import { RELEASE_FEED_URL, RELEASE_REPOSITORY } from "../src/helper/feed.ts";
import { assertBundleIdentity } from "../packaging/bundleIdentity.ts";
import {
    appFilesFrom,
    buildReleaseManifest,
    CHECKSUMS_ASSET_NAME,
    digestFile,
    modArtifactName,
    parseRepository,
    releaseFeedUrl,
    RELEASE_MANIFEST_ASSET_NAME,
    releaseTagFor,
    renderChecksums,
    renderReleaseManifest
} from "../packaging/manifest.ts";
import { authArgs, isNotarizationRequested, notarizeAndStaple, NOTARIZE_FLAG_VAR, readNotarizeAuth } from "../packaging/notarize.ts";
import { removeUnpackedOutputs } from "../packaging/unpacked.ts";
import { minAppVersionProblem } from "../packaging/minAppVersion.ts";
import { addonVersionProblem, addonZipFiles, checkAddonZips, placeAddonZips } from "../packaging/addonRelease.ts";
import { ADDON_VERSION, chromiumManifest, firefoxManifest, PACKAGED_FILES } from "./webManifest.mjs";

/**
 * The env var `electron-builder.js` reads to decide whether to sign at all.
 *
 * Its DEFAULT is not to sign — electron-builder would otherwise go looking in the
 * login keychain and sign with whatever it found, raising an authorisation prompt
 * on somebody's machine for a build nobody asked to be signed. This script is the
 * one place that turns it on, and only after the caller has already opted in with
 * ${NOTARIZE_FLAG_VAR}.
 */
const SIGN_FLAG_VAR = "SUBLINE_SIGN";

const run = promisify(execFile);

const INSTALLER_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = dirname(INSTALLER_DIR);
const MOD_DIR = join(INSTALLER_DIR, "build", "mod");
const OUT_DIR = join(INSTALLER_DIR, "release");
const WEB_DIR = join(INSTALLER_DIR, "build", "web");

const argv = process.argv.slice(2);
const has = flag => argv.includes(flag);

const options = {
    windows: has("--win"),
    dryRun: has("--dry-run"),
    skipTests: has("--skip-tests"),
    allowDirty: has("--allow-dirty"),
    skipPatchCheck: has("--skip-patch-check"),
    noAddon: has("--no-addon")
};

let step = 0;

function say(message) {
    process.stdout.write(`${message}\n`);
}

function heading(title, tag = "") {
    step += 1;
    say(`\n${step}. ${title}${tag === "" ? "" : `   ${tag}`}`);
}

function fail(message) {
    process.stderr.write(`\nrelease FAILED — ${message}\n`);
    process.exit(1);
}

function sh(command, args, cwd = INSTALLER_DIR) {
    say(`   $ ${command} ${args.join(" ")}`);
    execFileSync(command, args, { cwd, stdio: "inherit" });
}

/** `sh`, with extra environment. Named variables only — never a credential. */
function shWith(env, command, args, cwd = INSTALLER_DIR) {
    say(`   $ ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" ")} ${command} ${args.join(" ")}`);
    execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });
}

function capture(command, args, cwd = REPO_ROOT) {
    return execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
}

/**
 * APPLE CREDENTIALS FIRST (2026-10-14). The notarytool keychain profile has
 * gone missing twice (once after the Mac slept), and each time the run
 * failed only at notarizing, after the whole build. Now the run asks Apple
 * with the same credentials before anything is built, and stops in seconds
 * with the command that fixes it. Output is discarded: nothing is printed
 * that came from the keychain.
 */
async function checkAppleCredentials() {
    heading("Preflight: the Apple signing certificate and the notarizing login");
    if (!isNotarizationRequested(process.env)) {
        fail(`${NOTARIZE_FLAG_VAR} is not set. Set ${NOTARIZE_FLAG_VAR}=1 with credentials (see docs/RELEASING.md), or pass --dry-run.`);
    }
    if (!process.env.CSC_LINK) {
        let identities = "";
        try { identities = capture("security", ["find-identity", "-v", "-p", "codesigning"]); } catch { identities = ""; }
        if (!identities.includes("Developer ID Application")) {
            fail("no \"Developer ID Application\" certificate is in the login keychain, so the app cannot be signed. "
                + "See docs/RELEASING.md.");
        }
    }
    const { auth, missing } = readNotarizeAuth(process.env);
    if (auth === null) fail(`no Apple notarizing credentials are set. Looked for: ${missing.join(", ")}.`);
    try {
        await promisify(execFile)("/usr/bin/xcrun", ["notarytool", "history", ...authArgs(auth)], { timeout: 120_000 });
    } catch (error) {
        const why = String(error?.stderr || error?.message || error).split("\n").find(line => line.trim() !== "") ?? "unknown error";
        const fix = auth.kind === "keychain-profile"
            ? "\n  Fix it in Terminal, then run the release again:\n"
                + `  xcrun notarytool store-credentials ${auth.profile} --apple-id YOUR_APPLE_ID --team-id L6X42YFVTT`
            : "";
        fail(`Apple refused the notarizing credentials (${why.trim().slice(0, 200)}). Nothing was built.${fix}`);
    }
    say("   signing certificate found, Apple accepted the notarizing login");
}

/** The zip reader for the add-on check: the file's size, and macOS's own unzip. */
const ZIP_READER = {
    size: path => statSync(path).size,
    unzip: args => execFileSync("unzip", [...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
};

/** What each add-on zip must hold besides the build id: the manifest webManifest.mjs renders, and its files. */
const ADDON_EXPECTED = target => ({
    manifest: target === "chromium" ? chromiumManifest() : firefoxManifest(),
    files: addonZipFiles(PACKAGED_FILES[target])
});

async function main() {
    const version = JSON.parse(readFileSync(join(INSTALLER_DIR, "package.json"), "utf8")).version;
    const repository = parseRepository(RELEASE_REPOSITORY);
    const tag = releaseTagFor(version);

    // The URL a SHIPPED BUILD polls and the URL this release is published to,
    // proved equal rather than assumed. They are derived by two different
    // modules — `feed.ts` compiles into the app, `manifest.ts` only ever runs
    // here — and a release published one character away from the address every
    // installed copy is watching would look exactly like a release nobody made.
    if (releaseFeedUrl(repository) !== RELEASE_FEED_URL) {
        fail(
            `the release script would publish to ${releaseFeedUrl(repository)}, but shipped builds poll `
            + `${RELEASE_FEED_URL}. One of src/helper/feed.ts or packaging/manifest.ts is wrong.`
        );
    }

    say(`Subline ${version}  →  ${repository.owner}/${repository.name} ${tag}`);
    if (options.dryRun) say("DRY RUN: nothing will be signed or notarized.");
    else await checkAppleCredentials();

    /* -------------------------------------------------------------------- */
    heading("Preflight: the tree, the stamp and the suites");

    if (!options.allowDirty) {
        const dirty = capture("git", ["status", "--porcelain"]);
        if (dirty.length > 0) {
            fail(
                "the working tree is not clean, and the mod build id is a digest of the plugin's SOURCES — "
                + "a release built from uncommitted changes names a tree that exists nowhere else.\n"
                + `${dirty}\n  (--allow-dirty overrides this; do not use it for a real release.)`
            );
        }
    }
    // Nothing is sold while the Automatic product id is the placeholder, so no
    // release is built with it (scripts/placeholder.mjs).
    const placeholders = findPlaceholders(REPO_ROOT);
    if (placeholders.length > 0) {
        if (!placeholderAllowed()) fail(placeholderMessage(placeholders));
        say(`   WARNING: ${ALLOW_ENV}=1, building with the placeholder product id (dogfood only).`);
    }
    say(`   commit ${capture("git", ["rev-parse", "HEAD"])}`);
    sh("node", [join(REPO_ROOT, "scripts", "stampBuild.mjs"), "--check"], REPO_ROOT);
    // An app below the plugin's MIN_APP_VERSION would tell every user to
    // download it again (packaging/minAppVersion.ts).
    const minProblem = minAppVersionProblem(version, REPO_ROOT);
    if (minProblem !== null) fail(minProblem);
    // The add-on ships as the same version as the app (packaging/addonRelease.ts).
    const addonProblem = addonVersionProblem(ADDON_VERSION, version);
    if (addonProblem !== null) fail(addonProblem);

    /* -------------------------------------------------------------------- */
    // BUILT BEFORE THE TESTS (2026-10-14): the bundle tests check the mod in
    // build/mod against the plugin's build stamp. Run first, they checked
    // whatever an earlier build left there, and failed the 0.2.7 release run
    // on a correct tree. Now they check the bundle that ships.
    heading("Build the mod bundle (Vencord at the pinned commit + the plugin)");
    sh("pnpm", ["build:mod"]);
    // The add-on's two store zips, from the same pinned Vencord and plugin
    // (both built and checked; only Chromium's is released, see below).
    // Built before the tests for the same reason as the mod: the add-on
    // tests then check the zips that ship. build:web leaves build/mod alone.
    heading("Build the browser add-on (the Chromium and Firefox store zips)");
    sh("pnpm", ["build:web"]);

    if (!options.skipTests) {
        sh("pnpm", ["typecheck"]);
        sh("pnpm", ["test"]);
        sh("npx", ["vitest", "run"], join(REPO_ROOT, "src", "userplugins", "vcTranslate"));
    }

    /* -------------------------------------------------------------------- */
    // Every webpack patch that ships (the Vencord plugins build:mod keeps, and
    // Subline's own) against Discord's CURRENT public bundle. A patch that no
    // longer applies only logs a warning in the user's DevTools, and the feature
    // is silently gone: v0.2.0 shipped with no message popover buttons that way.
    // Stable must pass (users run it). PTB and Canary get Discord's changes
    // first: a failure there prints a loud box and the release goes on
    // (patchGate.mjs). Each run is spawned without throwing so all three report.
    heading("Check every shipped patch against Discord's live web bundle (Stable, PTB, Canary)");
    if (options.skipPatchCheck) {
        say("   SKIPPED (--skip-patch-check). Nothing proves these patches still apply to today's Discord, on any of the three channels.");
    } else {
        const results = [];
        for (const channel of ["stable", "ptb", "canary"]) {
            const args = [join(REPO_ROOT, "scripts", "checkPatches.mjs"), "--channel", channel];
            say(`   $ node ${args.join(" ")}`);
            const run = spawnSync("node", args, { cwd: REPO_ROOT, stdio: "inherit" });
            if (run.error) say(`   could not start the check: ${run.error.message}`);
            results.push({ channel, code: typeof run.status === "number" ? run.status : null });
        }
        const gate = patchGate(results);
        for (const warning of gate.warnings) say(`\n${warningBox(warning).join("\n")}\n`);
        if (gate.block) fail(gate.blockReason);
        say(`   Stable passes${gate.warnings.length === 0 ? ", and so do PTB and Canary" : ` (${gate.warnings.length} warning(s) above)`}.`);
    }

    /* -------------------------------------------------------------------- */
    heading("Check the bundle is the build this checkout produces");
    const stamp = computeStamp();
    const identity = assertBundleIdentity({
        bundleDir: MOD_DIR,
        expectedBuildId: stamp.buildId,
        expectedPluginVersion: stamp.version,
        inspect: inspectBundleDir
    });
    say(`   build ${identity.buildId}, plugin ${identity.pluginVersion}`);

    /* -------------------------------------------------------------------- */
    heading("Check the browser add-on zips are this build");
    // Both zips, read from the archive (packaging/addonRelease.ts). Any problem stops the release.
    try {
        for (const line of checkAddonZips(WEB_DIR, ADDON_VERSION, identity.buildId, ZIP_READER, ADDON_EXPECTED)) say(line);
    } catch (error) {
        fail(String(error?.message ?? error));
    }

    /* -------------------------------------------------------------------- */
    heading("Compile the app");
    sh("pnpm", ["build:app"]);

    /* -------------------------------------------------------------------- */
    heading("Package macOS", options.dryRun ? "" : "[SIGNING] [NOTARIZING]");
    // `release/` is cleared first. Step 10 lists everything in it and step 11
    // prints that list as a `gh release create` command — so a stale DMG from a
    // previous version sitting in there is how the wrong file gets uploaded.
    rmSync(OUT_DIR, { recursive: true, force: true });
    mkdirSync(OUT_DIR, { recursive: true });

    if (options.dryRun) {
        // Nothing reaches the keychain and nothing reaches Apple. The artefact is
        // an unsigned app, which is enough to prove the packaging works.
        say("   unsigned: --dry-run");
        shWith({ CSC_IDENTITY_AUTO_DISCOVERY: "false" }, "npx", ["electron-builder", "--mac"]);
    } else {
        if (!isNotarizationRequested(process.env)) {
            fail(
                `${NOTARIZE_FLAG_VAR} is not set. A signed-but-not-notarized build makes users hit Gatekeeper BEFORE `
                + "App Management — two walls instead of one (spec §4) — so this script will not produce one by "
                + `accident. Set ${NOTARIZE_FLAG_VAR}=1 with credentials (see docs/RELEASING.md), or pass --dry-run.`
            );
        }
        // The ONLY place ${SIGN_FLAG_VAR} is set. Signing is opt-in everywhere
        // else, so no other command in this repository can reach the keychain.
        shWith({ [SIGN_FLAG_VAR]: "1" }, "npx", ["electron-builder", "--mac"]);
    }

    /* -------------------------------------------------------------------- */
    if (options.windows) {
        heading("Package Windows", "[UNSIGNED — spec §1, §10]");
        shWith({ CSC_IDENTITY_AUTO_DISCOVERY: "false" }, "npx", ["electron-builder", "--win"]);
    }

    /* -------------------------------------------------------------------- */
    heading("Archive the mod bundle — the artefact the release manifest names");
    // `--keepParent` puts everything under a single `mod/` directory, which is
    // what `findBundleRoot` looks one level down for. `--sequesterRsrc` keeps
    // extended attributes out, so the bytes are the same on any machine.
    const modArchive = join(OUT_DIR, modArtifactName(identity.buildId));
    sh("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", MOD_DIR, modArchive]);

    /* -------------------------------------------------------------------- */
    heading("Put the browser add-on zips beside the app", options.noAddon ? "[SKIPPED: --no-addon]" : "");
    // Checked above. Only the released zips (RELEASED_ADDON_TARGETS: Chromium;
    // the held-back Firefox zip stays in build/web). In release/ they are in
    // SHA256SUMS and the publish list, and publish-release.sh attaches them
    // to the GitHub release. --no-addon:
    // none, so the release carries no add-on (publish with --no-addon too).
    for (const name of placeAddonZips(WEB_DIR, OUT_DIR, ADDON_VERSION, copyFileSync, !options.noAddon)) say(`   release/${name}`);

    /* -------------------------------------------------------------------- */
    heading("Notarize and staple the disk images", options.dryRun ? "[SKIPPED]" : "[NOTARIZING]");
    const disks = readdirSync(OUT_DIR).filter(name => name.endsWith(".dmg"));
    if (disks.length === 0) fail("electron-builder produced no .dmg, so there is nothing to release.");
    for (const name of disks) {
        if (options.dryRun) {
            say(`   would notarize and staple ${name}`);
            continue;
        }
        const outcome = await notarizeAndStaple({
            path: join(OUT_DIR, name),
            env: process.env,
            exec: (file, args) => run(file, [...args]),
            log: message => say(`   ${message}`)
        });
        if (outcome.status !== "notarized") fail(`${name} was not notarized: ${outcome.reason}`);
    }

    /* -------------------------------------------------------------------- */
    heading("Write the release manifest and the checksums");
    const artifact = digestFile(modArchive);
    // Every distributable, not only the mod bundle: the manifest is what the
    // HELPER checks, and SHA256SUMS is what a person checks. Read AFTER the
    // disk images were stapled, so the digests are of the bytes that ship.
    const distributables = readdirSync(OUT_DIR)
        .filter(name => /\.(dmg|zip|exe)$/.test(name))
        .map(name => digestFile(join(OUT_DIR, name)));
    // The app itself (0.2.15): a 0.2.15+ helper replaces itself with these
    // (src/helper/appUpdate.ts). Both disk images are required; the Windows
    // installer is named only when this run built it (--win).
    let app;
    try {
        app = appFilesFrom(version, distributables);
    } catch (error) {
        fail(String(error?.message ?? error));
    }
    const manifest = buildReleaseManifest({
        repository,
        tag,
        buildId: identity.buildId,
        pluginVersion: identity.pluginVersion,
        artifact,
        publishedAt: new Date().toISOString(),
        app
    });
    writeFileSync(join(OUT_DIR, RELEASE_MANIFEST_ASSET_NAME), renderReleaseManifest(manifest), "utf8");
    say(`   app ${app.version}: ${[app.macArm64.name, app.macX64.name, app.winX64?.name ?? "(no Windows installer: built without --win)"].join(", ")}`);
    writeFileSync(join(OUT_DIR, CHECKSUMS_ASSET_NAME), renderChecksums(distributables), "utf8");

    /* -------------------------------------------------------------------- */
    heading("Remove the unpacked app copies");
    // electron-builder leaves a full, runnable Subline.app in release/mac*/
    // (and win-unpacked/). Spotlight indexes them, and a user opened one by
    // mistake. Nothing after this point needs them: the app inside each DMG
    // was notarized and stapled during packaging, and every step above reads
    // only the .dmg/.zip/.exe files. See packaging/unpacked.ts.
    const unpacked = removeUnpackedOutputs(OUT_DIR);
    if (unpacked.skipped !== null) say(`   kept: ${unpacked.skipped}`);
    for (const name of unpacked.removed) say(`   removed ${join("release", name)}/`);

    /* -------------------------------------------------------------------- */
    heading("Ready to publish — this script does not");
    const assets = [RELEASE_MANIFEST_ASSET_NAME, CHECKSUMS_ASSET_NAME, ...distributables.map(d => d.name)];
    for (const name of assets) say(`   ${name}`);
    say("");
    say(`   feed URL once published:  ${releaseFeedUrl(repository)}`);
    say(`   artefact URL:             ${manifest.artifact.url}`);
    say("");
    say("   Publish with:");
    say(`     gh release create ${tag} --repo ${repository.owner}/${repository.name} \\`);
    say(`       --title "Subline ${version}" --notes-file <notes.md> \\`);
    for (const name of assets) say(`       ${join("release", name)} \\`);
}

main().catch(cause => fail(String(cause?.stack ?? cause)));
