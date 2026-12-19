#!/usr/bin/env node
/**
 * The checks of a MOD-ONLY release from main (ci/public/workflows/release-publish.yml,
 * owner decision 2026-12-19). A release whose app does not change needs nothing
 * on the owner's Mac: the new mod and add-on go out through the feed, and the
 * disk images and Windows installer of the live release are carried as they are
 * (scripts/publish-hotfix.sh, exactly as a machine patch fix goes out). A
 * release that changes the app needs the signed build on the owner's Mac.
 *
 *   node scripts/releasePublish.mjs preflight --repo DIR --rel DIR --ref SHA --feed FILE --latest TAG [--version X.Y.Z] [--out FILE]
 *   node scripts/releasePublish.mjs app-inputs --repo DIR --ref SHA --feed FILE [--out FILE]
 *   node scripts/releasePublish.mjs recheck --feed FILE --latest TAG --version V --build B --base V [--out FILE]
 *
 * preflight: the ref is a commit on origin/main; its stamp is current; the
 * live release is the latest one; the ref's version is strictly higher than
 * the live one (or it IS the live one, same build: "already published");
 * --version, when given, is the ref's; docs/release-notes/v<version>.md exists.
 *
 * app-inputs: nothing that goes into the disk images or the Windows installer
 * differs between the commit the carried app was built from (the dev tag
 * v<feed app.version>) and the ref (APP_INPUTS below), and the ref's plugin
 * does not ask for a newer app than the one carried (MIN_APP_VERSION,
 * MIN_MAC_APP_VERSION in appNotice.ts).
 *
 * recheck: right before the publish, the release the check job built on is
 * still the live one and the latest (liveRecheck).
 *
 * Each prints one plain line and writes { ok, ... , why } to --out. Exit 0
 * when ok, 1 when the release must not go out this way, 2 on wrong usage.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { cmpVersion } from "./compat.mjs";

/**
 * WHAT THE APP IS BUILT FROM (installer/package.json build:app, dist:*;
 * installer/electron-builder.js). The app is dist/ (tsc -p tsconfig.build.json
 * over installer/src/**, plus copyRenderer.mjs) and package.json, packed by
 * electron-builder with its hooks, entitlements, icons and NSIS script from
 * installer/packaging/, on the Electron that pnpm-lock.yaml pins.
 *
 * The app ALSO bundles a copy of the mod (extraResources build/mod), built
 * from the plugin, the Vencord pin and the mod build scripts. Those are left
 * out ON PURPOSE: a carried app installs its older mod, and the helper's first
 * run (RunAtLoad; installer never seeds lastUpdateCheckAt, so the check is due)
 * takes the feed's newer one (tests/helper.test.ts "a fresh install from a
 * carried app"). packaging/browser/ (the add-on) and packaging/branding/ (the
 * Subline tab inside Vencord) are built into the add-on and the mod, not the app.
 */
export const APP_INPUTS = [
    "installer/src/",
    "installer/packaging/",
    "installer/electron-builder.js",
    "installer/electron-builder.d.ts",
    "installer/tsconfig.json",
    "installer/tsconfig.build.json",
    "installer/tsconfig.renderer.json",
    "installer/scripts/copyRenderer.mjs",
    "installer/scripts/release.mjs",
    "installer/pnpm-lock.yaml",
    "installer/pnpm-workspace.yaml",
    "installer/.npmrc"
];
export const NOT_APP_INPUTS = ["installer/packaging/browser/", "installer/packaging/branding/"];
/** Inside the app as it is (electron-builder `files`); only its version may differ. */
export const APP_PACKAGE_JSON = "installer/package.json";
export const APP_NOTICE = "src/userplugins/vcTranslate/appNotice.ts";

/** Is this changed path an input of the app? */
export function isAppInput(path) {
    if (NOT_APP_INPUTS.some(p => path.startsWith(p))) return false;
    return APP_INPUTS.some(p => p.endsWith("/") ? path.startsWith(p) : path === p);
}

/** installer/package.json differs by more than its version (two texts, either may be null when absent). */
export function packageJsonDiffers(before, after) {
    if (before === after) return false;
    let a, b;
    try { a = JSON.parse(before); b = JSON.parse(after); } catch { return true; }
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return true;
    delete a.version; delete b.version;
    return JSON.stringify(a) !== JSON.stringify(b);
}

/** `export const NAME = "x.y.z"` out of a source text, or null. */
export function readConst(source, name) {
    const m = new RegExp(`export const ${name}\\s*=\\s*"(\\d+(?:\\.\\d+)*)"`).exec(String(source ?? ""));
    return m ? m[1] : null;
}

/**
 * The app-input verdict, pure. `changed`: paths that differ between the app's
 * build commit and the ref; `pkg`: installer/package.json before and after;
 * `notice`: appNotice.ts at the ref; `appVersion`: the carried app's version.
 */
export function appInputsVerdict({ changed, pkg, notice, appVersion }) {
    const inputs = changed.filter(isAppInput);
    if (packageJsonDiffers(pkg.before, pkg.after)) inputs.push(`${APP_PACKAGE_JSON} (more than its version)`);
    const problems = [];
    if (inputs.length) problems.push(`the app's inputs changed: ${inputs.slice(0, 8).join(", ")}${inputs.length > 8 ? ` and ${inputs.length - 8} more` : ""}`);
    for (const name of ["MIN_APP_VERSION", "MIN_MAC_APP_VERSION"]) {
        const min = readConst(notice, name);
        if (min === null) problems.push(`${name} is not readable in ${APP_NOTICE}`);
        else if (cmpVersion(appVersion, min) < 0) problems.push(`the plugin's ${name} is ${min}, above the carried app ${appVersion}: every new download would be told to update`);
    }
    return { ok: problems.length === 0, inputs, problems };
}

/** The live release from its feed file: version, build, the carried app's version. */
export function liveOf(feed) {
    const version = typeof feed?.pluginVersion === "string" ? feed.pluginVersion : null;
    const build = typeof feed?.buildId === "string" ? feed.buildId : null;
    const appVersion = typeof feed?.app?.version === "string" ? feed.app.version : null;
    return { version, build, appVersion };
}

/**
 * The preflight verdict, pure. kind: "go" (release it), "already" (this exact
 * build is live: change nothing), "stop" (with why).
 */
export function preflightVerdict({ onMain, stamp, stampCurrent, feed, latest, wanted, notes }) {
    const live = liveOf(feed);
    const stop = why => ({ kind: "stop", why, version: stamp?.version ?? null, build: stamp?.buildId ?? null, base: live.version, appVersion: live.appVersion });
    if (!onMain) return stop("the ref is not a commit on main");
    if (!stamp || !stamp.version || !stamp.buildId) return stop("the ref's build stamp could not be read");
    if (!stampCurrent) return stop("the ref's build stamp is stale (run node scripts/stampBuild.mjs and commit)");
    if (wanted && wanted !== stamp.version) return stop(`the ref is version ${stamp.version}, not ${wanted}`);
    if (!live.version || !live.build) return stop("the live feed could not be read");
    if (latest !== `v${live.version}`) return stop(`the latest release is ${latest || "unknown"}, but the feed serves ${live.version}`);
    if (stamp.version === live.version) {
        if (stamp.buildId === live.build) return { kind: "already", why: null, version: stamp.version, build: stamp.buildId, base: live.version, appVersion: live.appVersion };
        return stop(`${stamp.version} is live already with another build (${live.build}, not ${stamp.buildId})`);
    }
    if (cmpVersion(stamp.version, live.version) <= 0) return stop(`the ref is version ${stamp.version}, not higher than the live ${live.version}`);
    if (!notes) return stop(`docs/release-notes/v${stamp.version}.md is missing or empty at the ref`);
    if (!live.appVersion) return stop("the live release names no app, so the app files to carry are unknown");
    return { kind: "go", why: null, version: stamp.version, build: stamp.buildId, base: live.version, appVersion: live.appVersion };
}

/**
 * Right before the publish (release-publish.yml, job publish, under the
 * publish lock), pure: is what the check job saw still live? An autofix may
 * have published while the release was checked; then this release must never
 * go out over it. kind "go" or "stop".
 */
export function liveRecheck({ feed, latest, version, build, base }) {
    const live = liveOf(feed);
    if (!live.version || !live.build) return { kind: "stop", why: "the live feed could not be read just before the publish (network). Nothing was published; dispatch again." };
    // This very release is out already (another run of the same ref): publish-hotfix.sh keeps it and finishes the rest.
    if (live.version === version && live.build === build) return { kind: "go", why: null };
    if (live.version !== base || latest !== `v${base}`) {
        return { kind: "stop", why: `another release went out while this run checked (live now ${live.version}, latest release ${latest || "unknown"}; this run was built on ${base}). Nothing was published. Bump the version above ${live.version} and dispatch again.` };
    }
    if (cmpVersion(version, live.version) <= 0) return { kind: "stop", why: `the ref is version ${version}, not higher than the live ${live.version}. Nothing was published.` };
    return { kind: "go", why: null };
}

const git = (repo, ...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const gitOk = (repo, ...args) => { try { git(repo, ...args); return true; } catch { return false; } };
const show = (repo, ref, path) => { try { return git(repo, "show", `${ref}:${path}`); } catch { return null; } };

async function stampOf(rel) {
    const mod = await import(new URL(`file://${join(resolve(rel), "scripts", "stampBuild.mjs")}`).href);
    const s = mod.computeStamp();
    const file = readFileSync(join(rel, "src", "userplugins", "vcTranslate", "buildStamp.ts"), "utf8");
    // The same comparison as `node scripts/stampBuild.mjs --check`.
    return { stamp: { version: s.version, buildId: s.buildId }, current: file === mod.renderStamp(s) };
}

async function main(argv) {
    const cmd = argv[0];
    const arg = n => { const i = argv.indexOf(n); return i === -1 ? null : argv[i + 1]; };
    const out = arg("--out");
    const finish = (result, line) => {
        if (out) writeFileSync(out, JSON.stringify(result, null, 2));
        console.log(line);
        return result.ok ? 0 : 1;
    };
    if (cmd === "preflight") {
        const repo = arg("--repo"), rel = arg("--rel"), ref = arg("--ref"), feedFile = arg("--feed");
        if (!repo || !rel || !ref || !feedFile || arg("--latest") === null) { console.error("usage: releasePublish.mjs preflight --repo DIR --rel DIR --ref SHA --feed FILE --latest TAG [--version V] [--out F]"); return 2; }
        let feed = null;
        try { feed = JSON.parse(readFileSync(feedFile, "utf8")); } catch { feed = null; }
        const sha = (() => { try { return git(repo, "rev-parse", "--verify", `${ref}^{commit}`).trim(); } catch { return null; } })();
        const onMain = sha !== null && gitOk(repo, "merge-base", "--is-ancestor", sha, "origin/main");
        let stamp = null, current = false;
        // Only a commit on main gets its own script imported (a ref from
        // anywhere else never runs code here).
        try { if (sha && onMain) ({ stamp, current } = await stampOf(rel)); } catch { stamp = null; }
        const notesPath = join(rel, "docs", "release-notes", `v${stamp?.version ?? "?"}.md`);
        const notes = existsSync(notesPath) && readFileSync(notesPath, "utf8").trim() !== "";
        const v = preflightVerdict({ onMain, stamp, stampCurrent: current, feed, latest: arg("--latest"), wanted: arg("--version"), notes });
        const result = { ok: v.kind !== "stop", ...v, sha };
        const line = v.kind === "go" ? `preflight: Subline ${v.version} (build ${v.build}) on top of the live ${v.base}; the app ${v.appVersion} is carried`
            : v.kind === "already" ? `already published: Subline ${v.version} (build ${v.build}) is live`
            : `preflight STOP: ${v.why}`;
        return finish(result, line);
    }
    if (cmd === "app-inputs") {
        const repo = arg("--repo"), ref = arg("--ref"), feedFile = arg("--feed");
        if (!repo || !ref || !feedFile) { console.error("usage: releasePublish.mjs app-inputs --repo DIR --ref SHA --feed FILE [--out F]"); return 2; }
        let feed = null;
        try { feed = JSON.parse(readFileSync(feedFile, "utf8")); } catch { feed = null; }
        const appVersion = liveOf(feed).appVersion;
        if (!appVersion) return finish({ ok: false, why: "the live release names no app" }, "app-inputs STOP: the live release names no app, so what the carried app was built from is unknown");
        const from = `v${appVersion}`;
        if (!gitOk(repo, "rev-parse", "--verify", `refs/tags/${from}^{commit}`)) return finish({ ok: false, why: `no dev tag ${from}` }, `app-inputs STOP: the dev repo has no tag ${from} (the commit the carried app was built from)`);
        let changed;
        try { changed = git(repo, "diff", "--name-only", "--no-renames", from, ref).split("\n").filter(Boolean); } catch (e) { return finish({ ok: false, why: "git diff failed" }, `app-inputs STOP: git diff ${from} ${ref} failed`); }
        const v = appInputsVerdict({
            changed,
            pkg: { before: show(repo, from, APP_PACKAGE_JSON), after: show(repo, ref, APP_PACKAGE_JSON) },
            notice: show(repo, ref, APP_NOTICE),
            appVersion
        });
        const result = { ...v, from, appVersion, why: v.ok ? null : `this release changes the app; it needs the signed build on the owner Mac (${v.problems.join("; ")})` };
        return finish(result, v.ok ? `app-inputs: nothing the app is built from changed since ${from}; the app ${appVersion} is carried` : `app-inputs STOP: ${result.why}`);
    }
    if (cmd === "recheck") {
        const feedFile = arg("--feed"), version = arg("--version"), build = arg("--build"), base = arg("--base");
        if (!feedFile || !version || !build || !base || arg("--latest") === null) { console.error("usage: releasePublish.mjs recheck --feed FILE --latest TAG --version V --build B --base V [--out F]"); return 2; }
        let feed = null;
        try { feed = JSON.parse(readFileSync(feedFile, "utf8")); } catch { feed = null; }
        const v = liveRecheck({ feed, latest: arg("--latest"), version, build, base });
        return finish({ ok: v.kind === "go", ...v }, v.kind === "go" ? `recheck: ${base} is still live and the latest release; ${version} goes on top of it` : `recheck STOP: ${v.why}`);
    }
    console.error("usage: releasePublish.mjs preflight|app-inputs|recheck ...");
    return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(`releasePublish: ${e?.message ?? e}`); process.exit(2); });
}
