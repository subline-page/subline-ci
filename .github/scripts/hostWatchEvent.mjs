#!/usr/bin/env node
/**
 * The relay events for a watched Discord host update that did not PASS
 * (discord-update-first-start.yml, verdict job; relay/src/fixes.ts track
 * "update"). One JSON line per system that did not pass; nothing when every
 * system that ran passed.
 *
 *   node hostWatchEvent.mjs <first-start-verdict.json> <run url> <code ref>
 *
 * id: update-fail-<channel>-<os>-<new host> when Subline was NOT in the first
 * start of the new Discord on some update path (FAIL), or the model's reading
 * says the update changed a path no case exercises (NOT-COVERED: the owner's
 * rule makes that a failure). update-unsure-<...> when the check could not
 * tell (CRASHED, SETUP-FAILED incl. a build that failed, NO-UPDATE, MISSING,
 * JUDGE-FAILED). The relay mails once per id. Canary carries scope "canary"
 * (early warning, before Stable gets the host).
 *
 * The guard (the cold case's second half: Discord wiped and reinstalled, the
 * helper must repair it before the next start) is not an update path, but a
 * guard that failed is a user losing Subline: a system whose update paths all
 * passed still gets an event (Canary 1.0.1441, run 50721279769: every path
 * passed, the guard failed, and nothing reached the owner). Its id is the
 * system's id plus -guard: per host and Subline version, so a new break is
 * never folded into an older open row.
 *
 * The watch key is <channel>-<os>-<host>+<Subline version> (discordHostWatch.mjs):
 * the id carries both, so a new Subline release opens new rows.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CHANNEL = { stable: "Stable", ptb: "PTB", canary: "Canary" };
const OS = { mac: "macOS", win: "Windows" };
const FAILS = ["FAIL", "NOT-COVERED"];
/** The host of a watch key "<channel>-<os>-<host>+<version>" (or of an older key without "+"). */
const hostOfKey = k => String(k).split("+")[0].split("-").pop() || null;

/** The events for one verdict (pure). */
export function hostWatchEvents(v, runUrl, ref) {
    const ran = (v.oses ?? []).filter(os => v[os] !== "NOT-RUN");
    const bad = ran.flatMap(os => v[os] !== "PASS" ? [{ os, guard: false }]
        : ["FAIL", "MISSING", "SETUP-FAILED"].includes(v[`${os}Guard`]) ? [{ os, guard: true }] : []);
    return bad.map(({ os, guard }) => {
        const d = v[`${os}Detail`] ?? {};
        const fail = guard ? v[`${os}Guard`] === "FAIL" : FAILS.includes(v[os]);
        const to = d.to ?? (String(v.watchKey ?? "").includes(`-${os}-`) ? hostOfKey(v.watchKey) : null) ?? "unknown";
        const raw = String(v.watchKey ?? "").includes(`-${os}-`) ? v.watchKey : `${v.channel}-${os}-${to}`;
        const key = String(raw).toLowerCase().replace(/[^a-z0-9.-]/g, "-").slice(0, 60);
        const cases = v[`${os}Cases`] ? Object.entries(v[`${os}Cases`]).map(([c, r]) => `${c} ${r}`).join(", ") : null;
        const notes = (d.notes ?? []).join("; ");
        const reading = v[`${os}Reading`]?.summary ? `Reading: ${v[`${os}Reading`].summary}` : null;
        return {
            v: 1,
            kind: "human",
            track: "update",
            id: `update-${fail ? "fail" : "unsure"}-${key}${guard ? "-guard" : ""}`,
            target: "main",
            runUrl,
            ...(/^[\w./-]+$/.test(ref ?? "") && ref.length <= 120 ? { branch: ref } : {}),
            ...(/^[0-9a-f]{40}$/.test(v.sha ?? "") ? { commit: v.sha } : {}),
            reason: [
                `${CHANNEL[v.channel] ?? v.channel} ${OS[os]} ${d.from ?? "?"} -> ${to}`,
                `Result: ${v[os]}${guard ? `, but the guard (Discord wiped and reinstalled, repaired before the next start): ${v[`${os}Guard`]}` : ""}.${cases ? ` Cases: ${cases}.` : ""}${d.path ? ` Path: ${d.path}.` : ""}${d.base && d.base !== d.from ? ` Installed from ${d.base} first.` : ""}`,
                ...(notes ? [`Notes: ${notes}`] : []),
                ...(reading ? [reading] : []),
                `Code tested: ${ref} (${String(v.sha ?? "").slice(0, 10)}).`
            ].join(" | ").slice(0, 1990),
            gates: [guard
                ? { name: "Subline repaired after Discord was wiped and reinstalled", ok: false, detail: `${OS[os]}: guard ${v[`${os}Guard`]}` }
                : { name: "Subline in the first start of the new Discord, every update path", ok: false, detail: `${OS[os]}: ${v[os]}${cases ? ` (${cases})` : ""}`.slice(0, 300) }],
            ...(v.channel === "canary" ? { scope: "canary" } : {})
        };
    });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const [file, runUrl, ref] = process.argv.slice(2);
    for (const e of hostWatchEvents(JSON.parse(readFileSync(file, "utf8")), runUrl, ref)) process.stdout.write(JSON.stringify(e) + "\n");
}
