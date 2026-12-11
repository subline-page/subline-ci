#!/usr/bin/env node
/**
 * Dogfood: one helper run from THIS checkout's compiled code (dist/), for a
 * fix that lives in the app (not the mod), before a release. Run by the owner
 * in his own Terminal, never by an agent:
 *
 *   cd installer && pnpm build:app && node scripts/helperOnce.mjs --look
 *   cd installer && node scripts/helperOnce.mjs --run
 *
 * --look  only finds Discord and says what it sees. Writes nothing.
 * --run   one real helper run: repairs a Discord Subline looks after, with the
 *         mod already installed in ~/Library/Application Support/Subline/mod.
 *         It may show the usual restart window; "Later" is always safe.
 *
 * It never registers or rewrites the background helper (the LaunchAgent
 * keeps pointing at /Applications/Subline.app) and checks no update feed.
 */
import { homedir } from "node:os";

const mode = process.argv[2];
if (mode !== "--look" && mode !== "--run") {
    process.stderr.write("usage: node scripts/helperOnce.mjs --look | --run\n");
    process.exit(2);
}

const { createHelperPorts } = await import("../dist/helper/ports.js");
const { runHelperOnce } = await import("../dist/helper/helper.js");
const { inspectInstall } = await import("../dist/patcher/state.js");

const print = (level) => (event, fields) => process.stdout.write(`${level} ${event} ${JSON.stringify(fields ?? {})}\n`);
const log = { info: print("INFO "), warn: print("WARN "), error: print("ERROR") };
const ports = createHelperPorts({ productVersion: "0.2.15-dogfood", log, releaseManifestUrl: null });

const located = ports.locate();
if (!located.ok) {
    process.stdout.write(`No Discord found: ${located.error.code} ${located.error.message}\n`);
} else {
    for (const install of located.value) {
        const state = inspectInstall(install);
        process.stdout.write(
            `Discord ${install.branch}: real app ${install.rootPath}\n`
            + `  id ${install.stableId}, opens ${install.launchPath ?? install.rootPath}\n`
            + `  state ${state.ok ? state.value.kind : state.error.code}\n`
        );
    }
}
if (mode === "--look") process.exit(0);

const report = await runHelperOnce(ports);
process.stdout.write(`\n${report.summary}\nrepatched: ${JSON.stringify(report.repatched)} failed: ${JSON.stringify(report.failed)}\n`);
process.stdout.write(`(home ${homedir()})\n`);
