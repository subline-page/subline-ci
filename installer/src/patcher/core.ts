/**
 * macOS: Subline in Discord's desktop_core module, never inside Discord.app (0.2.15).
 *
 * WHY. Discord.app is code-signed and sealed. Any file added to or changed in
 * it (Contents/Resources/app.asar, a marker beside it) breaks the seal. A
 * Discord.app that has not been opened yet is then refused by Gatekeeper:
 * "“Discord” is damaged and can't be opened" (owner's Mac, macOS 26.7.1,
 * 2026-12-10: Discord 0.0.426 given Subline's stub before its first start).
 * A patched app that HAD been opened only starts because Gatekeeper caches its
 * first assessment. So Subline never writes inside a signed app on macOS.
 *
 * WHERE INSTEAD. Discord keeps its JavaScript modules outside the app:
 *   <branch>/app-<v>/modules/discord_desktop_core-<n>/discord_desktop_core/
 *     index.js       module.exports = require('./core.asar');   (Discord's own)
 *     core.asar      the desktop core: it creates the main window
 *     package.json   {"main": "index.js"}
 * Discord's bootstrap (the signed app.asar, bundle.js, read 2026-12-10 for
 * 0.0.426) adds `<host>/modules/<name>-<version>` to Node's global paths for
 * the versions its updater reports (_commitModulesInner), then
 * `requireNative("discord_desktop_core")` and `core.startup(...)`. Nothing
 * checks the module files' hashes at start. So index.js is Subline's entry:
 * a loader that runs Subline's main-process setup (patcher.js, desktop_core
 * mode: it patches BrowserWindow before core.asar creates the window) and
 * then exports Discord's core.asar exactly as Discord's own index.js does.
 * This is where BetterDiscord injects too.
 *
 * FAIL OPEN. Any problem with Subline (loader unreadable, throws) still
 * exports core.asar: Discord starts, without Subline.
 *
 * The original index.js is kept beside ours as _index.js (outside the app,
 * nothing is sealed there) and put back on uninstall.
 *
 * NO WRITE UNDER ANY .app, EVER (owner rule 2026-12-10), not even to take
 * out Subline's old app.asar patch of 0.2.14 and earlier: that one is read
 * only (hasLegacyAppPatch) and left in place. It fails open, loads the same
 * Subline once, and disappears with its Discord copy at the next update.
 */

import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "./realFs.js";
import { renameRetrying, unlinkRetrying } from "./retry.js";
import type { RetryHooks } from "./retry.js";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { ModBundle } from "../bundle/bundle.js";
import type { DiscordInstall } from "./locate.js";
import { markerPathFor, MARKER_FORMAT, readMarker, removeMarker, writeMarker } from "./marker.js";
import type { PatchMarker } from "./marker.js";
import { isOtherAccountLoader, isSublineLoaderPath, sameLoaderPath } from "./ownership.js";
import type { Result } from "./result.js";
import { err, ok } from "./result.js";
import { identifyModFromLoaderPath } from "./state.js";
import type { InspectOptions, InstallState, KnownMod, StateWarning } from "./state.js";
import { MAX_STUB_BYTES, readStub } from "./stub.js";
import { readDiscordVersion } from "./version.js";

export const CORE_MODULE_NAME = "discord_desktop_core";
export const CORE_INDEX_NAME = "index.js";
/** Discord's own index.js, kept beside ours. */
export const CORE_BACKUP_NAME = "_index.js";
const CORE_TEMP_NAME = ".subline-index.js.tmp";

/** Discord's own index.js, byte for byte (0.0.425 and 0.0.426, 41 bytes). */
export const CORE_ORIGINAL_INDEX = "module.exports = require('./core.asar');";

/**
 * Subline's index.js. The loader path is the first statement (`const L=<json>;`)
 * so it parses back without running anything.
 *
 * - `__sublineCoreDir` records which module folder Discord really loaded (the
 *   mod's host hook uses it to prove the move off app.asar is safe).
 * - `__sublineLoaded` is set by patcher.js: a Discord still started from an old
 *   app.asar stub has Subline already, and the loader then does nothing more.
 * - `__sublineEntry = "desktop_core"` tells patcher.js not to look for or load
 *   another app.asar (Discord's bootstrap is already running).
 * - Any error: Discord's core.asar is still exported, Discord starts.
 *
 * Must stay byte-identical to the mod's copy (vencordRewrites.mjs
 * MAC_CORE_FUNCTION sublineCoreLoader); a test runs both.
 */
export function coreLoaderSource(loaderPath: string): string {
    return `const L=${JSON.stringify(loaderPath)};\n`
        + "try{globalThis.__sublineCoreDir=__dirname;const f=require(\"fs\");f.accessSync(L,f.constants.R_OK);"
        + "if(!globalThis.__sublineLoaded){globalThis.__sublineEntry=\"desktop_core\";globalThis.__sublineLoaderPath=L;require(L)}}"
        + "catch(e){console.error(\"[Subline] not loaded; Discord starts without it\",e)}\n"
        + "module.exports=require(\"./core.asar\");\n";
}

const CORE_LOADER_RE = /^const L=("(?:[^"\\]|\\.)*");\n/;

/** The loader path of a Subline core loader, or null when the text is not one. */
export function parseCoreLoaderPath(source: string): string | null {
    const match = CORE_LOADER_RE.exec(source);
    if (match === null) return null;
    try {
        const value = JSON.parse(match[1]!) as unknown;
        return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
        return null;
    }
}

/** Discord's own index.js: a single export of ./core.asar, any quotes or spacing. */
export function isOriginalCoreIndex(source: string): boolean {
    return /^\s*module\.exports\s*=\s*require\(\s*(["'])\.\/core\.asar\1\s*\)\s*;?\s*$/.test(source);
}

/* ------------------------------------------------------------------------ *
 * Where the core lives
 * ------------------------------------------------------------------------ */

/**
 * Every desktop_core folder under a modules folder, newest module version
 * first: `discord_desktop_core-<n>/discord_desktop_core` (Discord's current
 * updater), then a bare `discord_desktop_core` (the old module updater).
 */
export function coreDirsIn(modulesDir: string): string[] {
    let names: string[];
    try {
        names = readdirSync(modulesDir);
    } catch {
        return [];
    }
    const versioned = names
        .map(name => /^discord_desktop_core-(\d+)$/.exec(name))
        .filter((m): m is RegExpExecArray => m !== null)
        .map(m => ({ n: Number(m[1]), dir: join(modulesDir, m[0], CORE_MODULE_NAME) }))
        .filter(entry => isDir(entry.dir))
        .sort((a, b) => b.n - a.n)
        .map(entry => entry.dir);
    const bare = join(modulesDir, CORE_MODULE_NAME);
    if (isDir(bare)) versioned.push(bare);
    return versioned;
}

function isDir(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

/** `<branch>/app-<v>/modules` for a host app `<branch>/app-<v>/<Name>.app`. */
export function hostModulesDir(hostAppPath: string): string {
    return join(dirname(hostAppPath.replace(/[\\/]+$/, "")), "modules");
}

/** Every desktop_core folder an install's Discord can load (the install's own first). */
export function coreDirsOf(install: DiscordInstall): string[] {
    const all = install.coreModulesDir === undefined ? [] : coreDirsIn(install.coreModulesDir);
    return [install.resourcesPath, ...all.filter(dir => dir !== install.resourcesPath)];
}

export function isCoreInstall(install: DiscordInstall): boolean {
    return install.target === "core";
}

/**
 * True when `path` is inside a code-signed macOS app bundle (an ancestor
 * `<Name>.app` with `Contents/_CodeSignature`). Subline never writes there:
 * a changed file breaks the seal, and macOS then calls Discord "damaged".
 */
export function insideSignedAppBundle(path: string): boolean {
    let current = path.replace(/[\\/]+$/, "");
    for (let i = 0; i < 64; i++) {
        if (/\.app$/i.test(basename(current)) && existsSync(join(current, "Contents", "_CodeSignature"))) return true;
        const parent = dirname(current);
        if (parent === current) return false;
        current = parent;
    }
    return false;
}

/* ------------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------------ */

type IndexRead =
    | { kind: "missing" }
    | { kind: "too-big" }
    | { kind: "unreadable"; message: string }
    | { kind: "ok"; text: string };

function readIndex(path: string): IndexRead {
    try {
        if (!existsSync(path)) return { kind: "missing" };
        if (statSync(path).size > MAX_STUB_BYTES) return { kind: "too-big" };
        return { kind: "ok", text: readFileSync(path, "utf8") };
    } catch (cause) {
        return { kind: "unreadable", message: cause instanceof Error ? cause.message : String(cause) };
    }
}

const MOD_NAMES: Record<KnownMod, string> = {
    subline: "Subline",
    vencord: "Vencord",
    equicord: "Equicord",
    betterdiscord: "BetterDiscord",
    unknown: "another client mod"
};

function modFromText(text: string): KnownMod {
    const lower = text.toLowerCase();
    if (lower.includes("betterdiscord")) return "betterdiscord";
    if (lower.includes("equicord")) return "equicord";
    if (lower.includes("vencord")) return "vencord";
    return "unknown";
}

/** The app.asar-shaped view of the signed app's Resources (for the old patch only). */
export function legacyAppView(install: DiscordInstall): DiscordInstall | null {
    if (install.appResourcesPath === undefined) return null;
    const resources = install.appResourcesPath;
    return {
        branch: install.branch,
        rootPath: install.rootPath,
        stableId: install.stableId,
        resourcesPath: resources,
        asarPath: join(resources, "app.asar"),
        backupPath: join(resources, "_app.asar"),
        buildInfoPath: install.buildInfoPath,
        fromExplicitPath: install.fromExplicitPath,
        ...(install.launchPath === undefined ? {} : { launchPath: install.launchPath })
    };
}

/**
 * Subline's OLD patch inside the signed app (0.2.14 and earlier): our stub at
 * app.asar or our marker or our _app.asar beside Discord's own. Read only:
 * Subline never writes under an .app (see CorePatchResult.legacyAppPatch).
 */
export function hasLegacyAppPatch(install: DiscordInstall, ownLoaderPaths: readonly string[] = []): boolean {
    const view = legacyAppView(install);
    if (view === null) return false;
    if (existsSync(markerPathFor(view.resourcesPath))) return true;
    if (!existsSync(view.asarPath)) return existsSync(view.backupPath);
    const stub = readStub(view.asarPath);
    return stub.ok && stub.value !== null && stub.value.loaderPath !== null
        && isSublineLoaderPath(stub.value.loaderPath, ownLoaderPaths);
}

function homeOf(options: InspectOptions): string {
    const platform = options.platform ?? process.platform;
    const env = options.env ?? process.env;
    return options.home ?? (platform === "win32" ? env.USERPROFILE : env.HOME) ?? homedir();
}

function markerStale(install: DiscordInstall, marker: PatchMarker, options: InspectOptions): boolean {
    if (marker.backupPath && !sameLoaderPath(marker.backupPath, install.backupPath, options)) return true;
    if (marker.discordVersion !== null && marker.discordVersion !== undefined) {
        const version = readDiscordVersion(install);
        if (version.ok && version.value.version !== marker.discordVersion) return true;
    }
    return false;
}

/** inspectInstall for a desktop_core install. Same states, same meanings. */
export function inspectCore(install: DiscordInstall, options: InspectOptions = {}): Result<InstallState> {
    if (!existsSync(install.resourcesPath)) {
        return err<InstallState>(
            "NOT_A_DISCORD_INSTALL",
            `${install.resourcesPath} does not exist, so Discord has not finished setting itself up here.`,
            { path: install.rootPath }
        );
    }
    const markerResult = readMarker(install.resourcesPath);
    const marker = markerResult.ok ? markerResult.value : null;
    const extraWarnings: StateWarning[] = markerResult.ok ? [] : ["marker-unreadable"];
    const markerProblem = markerResult.ok ? null : markerResult.error.message;
    const legacy = hasLegacyAppPatch(install, options.ownLoaderPaths ?? []);
    if (legacy) extraWarnings.push("legacy-app-patch");
    const hasBackup = existsSync(install.backupPath);
    const base = {
        install,
        hasBackup,
        marker,
        reason: null,
        ...(markerProblem === null ? {} : { markerProblem })
    };

    const index = readIndex(install.asarPath);
    if (index.kind === "missing") {
        return ok({
            ...base,
            kind: "broken",
            mod: null,
            modName: null,
            loaderPath: null,
            asarIsStub: false,
            reason: "asar-missing-backup-present",
            warnings: extraWarnings,
            summary: "Discord's desktop core has no index.js. Subline can write it again."
        });
    }
    if (index.kind === "unreadable") {
        return ok({
            ...base,
            kind: "broken",
            mod: null,
            modName: null,
            loaderPath: null,
            asarIsStub: false,
            reason: "asar-inaccessible",
            warnings: extraWarnings,
            summary: `Subline could not read Discord's desktop core index.js (${index.message}).`
        });
    }
    if (index.kind === "too-big") {
        return ok({
            ...base,
            kind: "broken",
            mod: null,
            modName: null,
            loaderPath: null,
            asarIsStub: false,
            reason: "asar-unrecognised",
            warnings: extraWarnings,
            summary: "Discord's desktop core index.js is not Discord's and not a loader Subline knows. Reinstall Discord from discord.com, then run Subline again."
        });
    }

    const text = index.text;
    if (isOriginalCoreIndex(text)) {
        return ok({
            ...base,
            kind: "unpatched",
            mod: null,
            modName: null,
            loaderPath: null,
            asarIsStub: false,
            warnings: [...(hasBackup ? ["stale-backup" as const] : []), ...extraWarnings],
            summary: legacy
                ? "Discord's desktop core is unmodified; Subline's old patch is still inside Discord.app."
                : "Discord is unmodified."
        });
    }

    const loaderPath = parseCoreLoaderPath(text);
    const markerAgrees = marker !== null && loaderPath !== null && sameLoaderPath(marker.loaderPath, loaderPath, options);
    const ours = loaderPath !== null && (markerAgrees || isSublineLoaderPath(loaderPath, options.ownLoaderPaths ?? [], options));
    if (ours) {
        const warnings: StateWarning[] = marker === null
            ? ["marker-missing"]
            : marker.loaderPath !== loaderPath
                ? ["marker-mismatch"]
                : markerStale(install, marker, options) ? ["marker-stale"] : [];
        const loaderPresent = existsSync(loaderPath);
        const platform = options.platform ?? process.platform;
        if (!loaderPresent && !isOtherAccountLoader(loaderPath, homeOf(options), platform)) warnings.push("loader-missing");
        return ok({
            ...base,
            // Discord's own index.js is known, so it can always be put back.
            hasBackup: true,
            kind: "patched-by-us",
            mod: "subline",
            modName: MOD_NAMES.subline,
            loaderPath,
            asarIsStub: true,
            warnings: [...warnings, ...extraWarnings],
            summary: "Subline is installed in Discord's desktop core; Discord.app is untouched.",
            stubForm: text === coreLoaderSource(loaderPath) ? "current" : "previous",
            loaderPresent,
            shadowedBy: null
        });
    }

    const mod = loaderPath !== null ? identifyModFromLoaderPath(loaderPath, options) : modFromText(text);
    const modName = MOD_NAMES[mod === "subline" ? "unknown" : mod];
    return ok({
        ...base,
        hasBackup: true,
        kind: "patched-by-other",
        mod: mod === "subline" ? "unknown" : mod,
        modName,
        loaderPath,
        asarIsStub: true,
        warnings: extraWarnings,
        summary: mod === "unknown" ? "Discord has already been modified by another client mod." : `${modName} is already installed here.`
    });
}

/** carriesOurMark for a desktop_core install: our marker, our loader in any core folder, or our old app patch. */
export function coreCarriesOurMark(install: DiscordInstall): boolean {
    for (const dir of coreDirsOf(install)) {
        if (existsSync(markerPathFor(dir))) return true;
        const index = readIndex(join(dir, CORE_INDEX_NAME));
        if (index.kind === "ok") {
            const loader = parseCoreLoaderPath(index.text);
            if (loader !== null && isSublineLoaderPath(loader)) return true;
        }
    }
    return hasLegacyAppPatch(install);
}

/* ------------------------------------------------------------------------ *
 * Writing (all of it outside Discord.app)
 * ------------------------------------------------------------------------ */

/** Write `text` to `path` through a temp file in the same folder, so index.js is whole at every moment. */
function writeAtomically(path: string, text: string, hooks: RetryHooks = {}): void {
    const temp = join(dirname(path), CORE_TEMP_NAME);
    const fd = openSync(temp, "w");
    try {
        writeFileSync(fd, text, "utf8");
        try {
            fsyncSync(fd);
        } catch {
            // Not every filesystem syncs; the rename is still atomic.
        }
    } finally {
        closeSync(fd);
    }
    try {
        renameRetrying(temp, path, hooks);
    } catch (cause) {
        try {
            unlinkSync(temp);
        } catch {
            // Never there, or gone.
        }
        throw cause;
    }
}

export interface CoreWrite {
    dir: string;
    ok: boolean;
    /** What happened: injected, already, skipped (another mod's), failed. */
    outcome: "injected" | "already" | "skipped" | "failed";
    code?: string;
}

function markerFor(dir: string, bundle: ModBundle, productVersion: string, discordVersion: string | null): PatchMarker {
    return {
        format: MARKER_FORMAT,
        product: "subline",
        productVersion,
        loaderPath: bundle.loaderPath,
        pluginBuildId: bundle.buildId,
        discordVersion,
        backupPath: join(dir, CORE_BACKUP_NAME),
        patchedAt: new Date().toISOString()
    };
}

/**
 * Put Subline's loader into one desktop_core folder. `force`: replace whatever
 * index.js is there (ours of another form, or another mod's the user chose to
 * replace); otherwise only Discord's own or ours is replaced.
 */
function injectCoreDir(
    dir: string,
    bundle: ModBundle,
    productVersion: string,
    discordVersion: string | null,
    force: boolean,
    hooks: RetryHooks
): CoreWrite & { backupCreated: boolean } {
    const indexPath = join(dir, CORE_INDEX_NAME);
    const backupPath = join(dir, CORE_BACKUP_NAME);
    const wanted = coreLoaderSource(bundle.loaderPath);
    let backupCreated = false;
    try {
        const index = readIndex(indexPath);
        const current = index.kind === "ok" ? index.text : null;
        const original = current !== null && isOriginalCoreIndex(current);
        const loader = current === null ? null : parseCoreLoaderPath(current);
        const ourLoader = loader !== null && (sameLoaderPath(loader, bundle.loaderPath) || isSublineLoaderPath(loader, [bundle.loaderPath]));
        if (!force && !original && !ourLoader && index.kind !== "missing") {
            return { dir, ok: false, outcome: "skipped", code: "FOREIGN", backupCreated };
        }
        const markerNow = readMarker(dir);
        const markerOk = markerNow.ok && markerNow.value !== null
            && sameLoaderPath(markerNow.value.loaderPath, bundle.loaderPath)
            && markerNow.value.pluginBuildId === bundle.buildId
            && markerNow.value.backupPath === backupPath
            && (discordVersion === null || markerNow.value.discordVersion === discordVersion);
        if (current === wanted && markerOk) return { dir, ok: true, outcome: "already", backupCreated };
        // Discord's own index.js is kept (once) before it is replaced.
        if (original && !existsSync(backupPath)) {
            writeAtomicallyTo(backupPath, current!, hooks);
            backupCreated = true;
        }
        if (current !== wanted) writeAtomically(indexPath, wanted, hooks);
        const marked = writeMarker(dir, markerFor(dir, bundle, productVersion, discordVersion), hooks);
        if (!marked.ok) return { dir, ok: false, outcome: "failed", code: marked.error.code, backupCreated };
        return { dir, ok: true, outcome: "injected", backupCreated };
    } catch (cause) {
        const code = (cause as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN";
        return { dir, ok: false, outcome: "failed", code, backupCreated };
    }
}

function writeAtomicallyTo(path: string, text: string, hooks: RetryHooks): void {
    const temp = `${path}.tmp`;
    writeFileSync(temp, text, "utf8");
    try {
        renameRetrying(temp, path, hooks);
    } catch (cause) {
        try {
            unlinkSync(temp);
        } catch {
            // gone
        }
        throw cause;
    }
}

export interface CorePatchResult {
    writes: CoreWrite[];
    backupCreated: boolean;
    discordVersion: string | null;
    /**
     * Subline's OLD patch (0.2.14 and earlier) is still inside Discord.app.
     * It is left exactly as it is (owner rule 2026-12-10: no Subline code
     * writes under any .app on macOS, ever). It fails open and boots
     * Discord's own _app.asar, it loads the same Subline once (the core
     * loader then does nothing), and it goes away with that Discord copy at
     * Discord's next update.
     */
    legacyAppPatch: boolean;
}

/**
 * Give an install's Discord Subline through its desktop_core folders. The
 * install's own folder must succeed; its other module versions are best
 * effort. Then, and only then, Subline's old patch inside Discord.app is
 * taken out (Discord's own app.asar put back).
 */
export function injectCore(
    install: DiscordInstall,
    bundle: ModBundle,
    productVersion: string,
    force: boolean,
    hooks: RetryHooks = {}
): Result<CorePatchResult> {
    const version = readDiscordVersion(install);
    const discordVersion = version.ok ? version.value.version : null;
    const writes: CoreWrite[] = [];
    let backupCreated = false;
    for (const dir of coreDirsOf(install)) {
        const isMain = dir === install.resourcesPath;
        const write = injectCoreDir(dir, bundle, productVersion, discordVersion, isMain && force, hooks);
        backupCreated ||= write.backupCreated;
        writes.push({ dir: write.dir, ok: write.ok, outcome: write.outcome, ...(write.code === undefined ? {} : { code: write.code }) });
        if (isMain && !write.ok) {
            return err<CorePatchResult>(
                write.outcome === "skipped" ? "FOREIGN_MOD_PRESENT" : "IO_ERROR",
                write.outcome === "skipped"
                    ? "Another client mod is already installed in Discord's desktop core."
                    : `Subline could not write Discord's desktop core index.js (${write.code ?? "unknown"}).`,
                { path: join(dir, CORE_INDEX_NAME) }
            );
        }
    }
    const verified = verifyCore(install, { loaderPath: bundle.loaderPath, buildId: bundle.buildId });
    if (!verified.ok) return verified as Result<never>;
    return ok({ writes, backupCreated, discordVersion, legacyAppPatch: hasLegacyAppPatch(install, [bundle.loaderPath]) });
}

/** Read the core back: our current loader for this bundle, and a marker naming this build. */
export function verifyCore(install: DiscordInstall, expected: { loaderPath: string; buildId: string }): Result<true> {
    const index = readIndex(install.asarPath);
    if (index.kind !== "ok") {
        return err<true>("VERIFICATION_FAILED", "Discord's desktop core index.js could not be read back.", { path: install.asarPath });
    }
    const loader = parseCoreLoaderPath(index.text);
    if (loader === null || !sameLoaderPath(loader, expected.loaderPath) || index.text !== coreLoaderSource(loader)) {
        return err<true>("VERIFICATION_FAILED", "Discord's desktop core index.js is not Subline's loader for this bundle.", { path: install.asarPath });
    }
    const marker = readMarker(install.resourcesPath);
    if (!marker.ok || marker.value === null || !sameLoaderPath(marker.value.loaderPath, expected.loaderPath)) {
        return err<true>("VERIFICATION_FAILED", "The patch marker is missing or points at a different loader.", { path: markerPathFor(install.resourcesPath) });
    }
    if (marker.value.pluginBuildId !== expected.buildId) {
        return err<true>(
            "VERIFICATION_FAILED",
            `The patch marker records build ${marker.value.pluginBuildId ?? "none"} instead of ${expected.buildId}.`,
            { path: markerPathFor(install.resourcesPath) }
        );
    }
    return ok(true);
}

/** Only the index.js check of verifyCore (verifyStubAndBackup's counterpart). */
export function verifyCoreIndex(install: DiscordInstall, loaderPath: string): Result<true> {
    const index = readIndex(install.asarPath);
    if (index.kind !== "ok") {
        return err<true>("VERIFICATION_FAILED", "Discord's desktop core index.js could not be read back.", { path: install.asarPath });
    }
    const loader = parseCoreLoaderPath(index.text);
    if (loader === null || !sameLoaderPath(loader, loaderPath) || index.text !== coreLoaderSource(loader)) {
        return err<true>("VERIFICATION_FAILED", "Discord's desktop core index.js is not Subline's loader for this bundle.", { path: install.asarPath });
    }
    return ok(true);
}

/* ------------------------------------------------------------------------ *
 * Removing
 * ------------------------------------------------------------------------ */

export interface CoreRemoval {
    restored: boolean;
    removed: string[];
    problems: string[];
    /** Subline's old patch is still inside Discord.app (left as it is). */
    legacyAppPatch: boolean;
}

/**
 * Put Discord's own index.js back in every desktop_core folder that carries
 * Subline's loader (or, with `force`, any loader), and remove our marker and
 * _index.js. Never writes under an .app. `dryRun` writes nothing.
 */
export function removeCore(install: DiscordInstall, options: { force?: boolean; dryRun?: boolean; ownLoaderPaths?: readonly string[]; hooks?: RetryHooks } = {}): CoreRemoval {
    const removed: string[] = [];
    const problems: string[] = [];
    let restored = false;
    const hooks = options.hooks ?? {};
    for (const dir of coreDirsOf(install)) {
        const indexPath = join(dir, CORE_INDEX_NAME);
        const backupPath = join(dir, CORE_BACKUP_NAME);
        const index = readIndex(indexPath);
        const text = index.kind === "ok" ? index.text : null;
        const loader = text === null ? null : parseCoreLoaderPath(text);
        const ours = loader !== null && isSublineLoaderPath(loader, options.ownLoaderPaths ?? []);
        const markerThere = existsSync(markerPathFor(dir));
        // Ours (by path, or a loader with our marker beside it), or anything when
        // forced. A missing index.js with our marker: Discord's own is written.
        const replace = text === null
            ? markerThere && index.kind === "missing"
            : !isOriginalCoreIndex(text) && (ours || (markerThere && loader !== null) || options.force === true);
        if (options.dryRun === true) {
            if (replace) restored = true;
            continue;
        }
        try {
            if (replace) {
                let original = CORE_ORIGINAL_INDEX;
                const saved = readIndex(backupPath);
                if (saved.kind === "ok" && isOriginalCoreIndex(saved.text)) original = saved.text;
                writeAtomically(indexPath, original, hooks);
                restored = true;
            }
            if (existsSync(backupPath) && (replace || markerThere)) {
                unlinkRetrying(backupPath, hooks);
                removed.push(backupPath);
            }
            const marker = removeMarker(dir, hooks);
            if (marker.ok && marker.value) removed.push(markerPathFor(dir));
            if (!marker.ok) problems.push(`${marker.error.code} ${markerPathFor(dir)}`);
        } catch (cause) {
            problems.push(`${(cause as NodeJS.ErrnoException | undefined)?.code ?? "UNKNOWN"} ${indexPath}`);
        }
    }
    // Subline's old patch inside Discord.app (if any) is left as it is: see
    // CorePatchResult.legacyAppPatch. Nothing here writes under an .app.
    return { restored, removed, problems, legacyAppPatch: hasLegacyAppPatch(install, options.ownLoaderPaths ?? []) };
}

/** For tests and logs: the state of every core folder of an install, one word each. */
export function describeCoreDirs(install: DiscordInstall): string[] {
    return coreDirsOf(install).map(dir => {
        const index = readIndex(join(dir, CORE_INDEX_NAME));
        if (index.kind !== "ok") return `${basename(dirname(dir))}:${index.kind}`;
        if (isOriginalCoreIndex(index.text)) return `${basename(dirname(dir))}:original`;
        return `${basename(dirname(dir))}:${parseCoreLoaderPath(index.text) === null ? "foreign" : "subline"}`;
    });
}
