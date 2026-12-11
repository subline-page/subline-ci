/**
 * macOS: the core guard (0.2.15). Subline in the FIRST start of a new Discord.
 *
 * Subline lives in Discord's desktop_core index.js, outside the signed
 * Discord.app (patcher/core.ts). Discord's updater installs every new version
 * into a new `<branch>/app-<v>` folder with its own modules, Discord's own
 * index.js among them. When the update is found at a COLD start, the old
 * Discord installs it during its splash screen and relaunches into it before
 * it ever loads its desktop_core, so Subline (which loads from there) is not
 * running to give the new copy Subline. Discord's bootstrap writes
 * `<branch>/install-state/app.toml` (`next = "<v>"`) right before that
 * relaunch: the launcher reads it to know which copy to start.
 *
 * So a tiny launchd agent watches install-state. launchd starts `/bin/sh`
 * with the script below within milliseconds of the write; for about 15 s it
 * replaces Discord's own index.js in every app-<v> of the managed branches
 * with Subline's loader (a copy of core-index.js, written by Subline). The new
 * Discord's splash runs its own update check before it loads desktop_core,
 * which leaves ample time. The full helper (also woken by install-state)
 * writes the marker and checks everything afterwards.
 *
 * SAFE BY CONSTRUCTION: it writes only index.js files whose text is exactly
 * Discord's own, only under `<branch>/app-<v>/modules`, never inside an
 * `.app`, through a temp file and a rename; Discord's own index.js is kept as
 * _index.js. Subline's loader fails open (Discord starts without Subline on
 * any problem). Paths are positional arguments, never spliced into the script.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "../patcher/realFs.js";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { coreLoaderSource } from "../patcher/core.js";
import type { Result } from "../patcher/result.js";
import { fsError, ok, rewrap } from "../patcher/result.js";
import type { LaunchctlPort } from "./launchAgent.js";
import { MAC_BUNDLE_ID } from "./appUpdate.js";
import { LAUNCH_AGENTS_DIR_NAME } from "./launchAgent.js";

export const CORE_GUARD_LABEL = "com.subline.coreguard";
export const CORE_GUARD_SCRIPT_NAME = "core-guard.sh";
export const CORE_GUARD_LOADER_NAME = "core-index.js";
export const CORE_GUARD_LOG_NAME = "core-guard.log";

/** The script. Static text: every path comes in as an argument. */
export const CORE_GUARD_SCRIPT = `#!/bin/sh
# Subline core guard (written by Subline, helper/coreGuard.ts).
# Gives a NEW Discord Subline before its first start: Subline's loader goes
# into Discord's desktop_core index.js, OUTSIDE Discord.app (never inside it).
# Only an index.js that is exactly Discord's own is replaced.
# Arguments: <loader file> <log file> <Discord branch folder>...
loader="$1"; log="$2"; shift 2
[ -f "$loader" ] || exit 0
orig="module.exports = require('./core.asar');"
rounds="\${SUBLINE_CORE_GUARD_ROUNDS:-60}"
n=0
while [ "$n" -lt "$rounds" ]; do
  for branch in "$@"; do
    for f in "$branch"/app-*/modules/discord_desktop_core-*/discord_desktop_core/index.js "$branch"/app-*/modules/discord_desktop_core/index.js; do
      [ -f "$f" ] || continue
      [ "$(cat "$f" 2>/dev/null)" = "$orig" ] || continue
      d="\${f%/index.js}"
      [ -e "$d/_index.js" ] || cp "$f" "$d/_index.js" 2>/dev/null
      if cp "$loader" "$d/.subline-index.js.tmp" 2>/dev/null && mv -f "$d/.subline-index.js.tmp" "$f" 2>/dev/null; then
        printf '%s injected %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$d" >> "$log" 2>/dev/null
      else
        rm -f "$d/.subline-index.js.tmp" 2>/dev/null
        printf '%s failed %s\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$d" >> "$log" 2>/dev/null
      fi
    done
  done
  n=$((n + 1))
  [ "$n" -lt "$rounds" ] && sleep 0.25
done
exit 0
`;

export interface CoreGuardPaths {
    script: string;
    loader: string;
    log: string;
    plist: string;
}

export function coreGuardPaths(home: string = homedir()): CoreGuardPaths {
    const support = join(home, "Library", "Application Support", "Subline");
    return {
        script: join(support, CORE_GUARD_SCRIPT_NAME),
        loader: join(support, CORE_GUARD_LOADER_NAME),
        log: join(support, CORE_GUARD_LOG_NAME),
        plist: join(home, "Library", LAUNCH_AGENTS_DIR_NAME, `${CORE_GUARD_LABEL}.plist`)
    };
}

/**
 * The Discord branch folder (`…/Application Support/discord`) a desktop_core
 * folder belongs to: the parent of its `app-<v>`. Null for anything else.
 */
export function branchDirOfCore(coreDir: string): string | null {
    let current = coreDir.replace(/\/+$/, "");
    for (let i = 0; i < 6; i++) {
        const parent = dirname(current);
        if (parent === current) return null;
        if (/^app-\d+(\.\d+)*$/.test(basename(current))) return parent;
        current = parent;
    }
    return null;
}

function xml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/**
 * The agent's plist: /bin/sh with the script, woken by install-state (the switch to a new copy) and at login.
 * AssociatedBundleIdentifiers names Subline as the owner, so macOS Login Items and its
 * "Background Activity" notice can show Subline instead of the bare program name "sh".
 */
export function renderCoreGuardPlist(paths: CoreGuardPaths, branchDirs: readonly string[]): string {
    const branches = [...new Set(branchDirs)].sort();
    const args = ["/bin/sh", paths.script, paths.loader, paths.log, ...branches];
    const watch = branches.flatMap(branch => [join(branch, "install-state"), join(branch, "install-state", "app.toml")]);
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${CORE_GUARD_LABEL}</string>
    <key>AssociatedBundleIdentifiers</key>
    <array>
        <string>${MAC_BUNDLE_ID}</string>
    </array>
    <key>ProgramArguments</key>
    <array>
${args.map(a => `        <string>${xml(a)}</string>`).join("\n")}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>WatchPaths</key>
    <array>
${watch.map(p => `        <string>${xml(p)}</string>`).join("\n")}
    </array>
    <key>ThrottleInterval</key>
    <integer>1</integer>
</dict>
</plist>
`;
}

export interface CoreGuardReport {
    /** What changed: files and/or the registration. */
    wroteFiles: boolean;
    registered: boolean;
    branchDirs: string[];
}

function writeIfChanged(path: string, text: string, mode?: number): boolean {
    try {
        if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
    } catch {
        // Unreadable: rewrite it.
    }
    mkdirSync(dirname(path), { recursive: true });
    const temp = `${path}.tmp`;
    writeFileSync(temp, text, mode === undefined ? "utf8" : { encoding: "utf8", mode });
    renameSync(temp, path);
    return true;
}

/**
 * Make the core guard current: the script, Subline's loader copy, and the
 * agent, registered. Idempotent; re-registers only when the plist changed or
 * launchd does not list it.
 */
export async function ensureCoreGuard(options: {
    loaderPath: string;
    branchDirs: readonly string[];
    uid: number;
    launchctl: LaunchctlPort;
    home?: string;
    platform?: NodeJS.Platform;
}): Promise<Result<CoreGuardReport>> {
    if ((options.platform ?? process.platform) !== "darwin") return ok({ wroteFiles: false, registered: false, branchDirs: [] });
    const home = options.home ?? homedir();
    const paths = coreGuardPaths(home);
    const branchDirs = [...new Set(options.branchDirs.length > 0 ? options.branchDirs : [join(home, "Library", "Application Support", "discord")])].sort();
    let wroteFiles = false;
    let plistChanged = false;
    try {
        wroteFiles = writeIfChanged(paths.script, CORE_GUARD_SCRIPT, 0o755) || wroteFiles;
        wroteFiles = writeIfChanged(paths.loader, coreLoaderSource(options.loaderPath)) || wroteFiles;
        plistChanged = writeIfChanged(paths.plist, renderCoreGuardPlist(paths, branchDirs));
    } catch (cause) {
        return fsError<CoreGuardReport>(cause, paths.plist, "write Subline's core guard");
    }
    const loaded = await options.launchctl.isLoaded(CORE_GUARD_LABEL, options.uid);
    if (!plistChanged && loaded) return ok({ wroteFiles, registered: false, branchDirs });
    if (loaded) await options.launchctl.bootout(CORE_GUARD_LABEL, options.uid);
    const boot = await options.launchctl.bootstrap(paths.plist, options.uid);
    if (!boot.ok) return rewrap<CoreGuardReport>(boot.error, { code: "HELPER_REGISTRATION_FAILED", path: paths.plist });
    return ok({ wroteFiles, registered: true, branchDirs });
}

/** Unregister the core guard and remove its files. ok(false) when there was nothing. */
export async function removeCoreGuard(options: { uid: number; launchctl: LaunchctlPort; home?: string }): Promise<Result<boolean>> {
    const paths = coreGuardPaths(options.home ?? homedir());
    let any = false;
    if (await options.launchctl.isLoaded(CORE_GUARD_LABEL, options.uid)) {
        await options.launchctl.bootout(CORE_GUARD_LABEL, options.uid);
        any = true;
    }
    for (const path of [paths.plist, paths.script, paths.loader]) {
        try {
            if (existsSync(path)) {
                rmSync(path, { force: true });
                any = true;
            }
        } catch (cause) {
            return fsError<boolean>(cause, path, "remove Subline's core guard");
        }
    }
    return ok(any);
}
