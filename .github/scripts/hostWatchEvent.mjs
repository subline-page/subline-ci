#!/usr/bin/env node
/**
 * The relay event for a watched Discord host update that did not PASS
 * (discord-update-first-start.yml, verdict job; relay/src/fixes.ts track
 * "update"). Prints nothing when every system that ran passed.
 *
 *   node hostWatchEvent.mjs <first-start-verdict.json> <run url> <code ref>
 *
 * id: update-fail-<watch key> for a real FAIL (Subline not in the first start
 * of the new Discord), update-unsure-<watch key> when the check could not
 * tell (CRASHED, SETUP-FAILED, NO-UPDATE, MISSING). The relay mails once per id.
 */
import { readFileSync } from "node:fs";

const [file, runUrl, ref] = process.argv.slice(2);
const v = JSON.parse(readFileSync(file, "utf8"));
const CHANNEL = { stable: "Stable", ptb: "PTB", canary: "Canary" };
const OS = { mac: "macOS", win: "Windows" };
const ran = (v.oses ?? []).filter(os => v[os] !== "NOT-RUN");
const bad = ran.filter(os => v[os] !== "PASS");
if (bad.length === 0) process.exit(0);

const os = bad[0];
const d = v[`${os}Detail`] ?? {};
const fail = v[os] === "FAIL";
const key = String(v.watchKey ?? `${v.channel}-${os}-unknown`).toLowerCase().replace(/[^a-z0-9.-]/g, "-").slice(0, 60);
const to = d.to ?? String(v.watchKey ?? "").split("-").pop() ?? "?";
const notes = (d.notes ?? []).join("; ");
const event = {
    v: 1,
    kind: "human",
    track: "update",
    id: `update-${fail ? "fail" : "unsure"}-${key}`,
    target: "main",
    runUrl,
    ...(/^[\w./-]+$/.test(ref ?? "") && ref.length <= 120 ? { branch: ref } : {}),
    ...(/^[0-9a-f]{40}$/.test(v.sha ?? "") ? { commit: v.sha } : {}),
    reason: [
        `${CHANNEL[v.channel] ?? v.channel} ${OS[os]} ${d.from ?? "?"} -> ${to}`,
        `Result: ${v[os]}.${d.path ? ` Path: ${d.path}.` : ""}${d.base && d.base !== d.from ? ` Installed from ${d.base} first.` : ""}`,
        ...(notes ? [`Notes: ${notes}`] : []),
        `Code tested: ${ref} (${String(v.sha ?? "").slice(0, 10)}).`
    ].join(" | ").slice(0, 1990),
    gates: [{ name: "Subline in the first start of the new Discord", ok: false, detail: `${OS[os]}: ${v[os]}` }],
    ...(v.channel === "canary" ? { scope: "canary" } : {})
};
process.stdout.write(JSON.stringify(event) + "\n");
