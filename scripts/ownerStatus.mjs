#!/usr/bin/env node
/**
 * The owner page in a few lines, for the start of a Claude Code session
 * (SessionStart hook: node ~/dev/discord-translate/scripts/ownerStatus.mjs).
 *
 * Reads https://relay.subline.page/admin/health, /admin/fixes and /admin/silent with the
 * admin token from ~/.config/subline/admin-token (never printed), and prints
 * at most 10 short lines: open alarms (channel, patch, branches, since), fix
 * states (ready to publish, needs a person, published or put on main in the
 * last 2 days), regular users whose computer went silent (silent.ts; paying
 * first) and the ones back in the last 3 days, or "all clear". Finishes within 5 s. Any failure (no token
 * file, network, a bad answer) prints one calm line and exits 0: a session
 * start never fails because of this script.
 *
 *   node scripts/ownerStatus.mjs [--now MS] [--health FILE --fixes FILE [--silent FILE]]
 * --health/--fixes/--silent read saved answers instead of the network (tests).
 * A silent list that cannot be read is left out (the other lines still print).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RELAY = "https://relay.subline.page";
export const MAX_LINES = 10;
const UNREACHABLE = "Subline owner page not reachable.";
const RECENT_MS = 2 * 86_400_000;
const IST_MS = 5.5 * 3_600_000;
const CHANNEL = { stable: "Stable", ptb: "PTB", canary: "Canary" };

/** "14:05 IST" plus the age, e.g. "since 14:05 IST (3 h)". */
function since(at, now) {
    if (typeof at !== "number") return "";
    const d = new Date(at + IST_MS);
    const hm = `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    const mins = Math.max(0, Math.floor((now - at) / 60_000));
    const age = mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.floor(mins / 60)} h` : `${Math.floor(mins / 1440)} d`;
    const day = now - at >= 86_400_000 ? `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ` : "";
    return `since ${day}${hm} IST (${age})`;
}

const clip = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

const OS_WORDS = { mac: "Mac", win: "Windows", linux: "Linux", other: "other OS", unknown: "OS not reported" };
const appWords = a => a === "not reported yet" ? "app not reported" : String(a).startsWith("addon/") ? `add-on ${String(a).slice(6)}` : `app ${a}`;

/** The lines for one health, one fixes and (optional) one silent answer. Pure. */
export function statusLines(health, fixes, now, silent = null) {
    const lines = [];
    // Alarms: the same text on several branches is one line.
    const groups = new Map();
    for (const a of health?.watcher?.alarms ?? []) {
        const m = /^fail:([\w.-]+):(stable|ptb|canary)$/.exec(String(a.id ?? ""));
        const key = String(a.text ?? a.id);
        const g = groups.get(key) ?? { text: key, branches: [], openedAt: a.openedAt, held: false };
        if (m) g.branches.push(m[1]);
        if (typeof a.openedAt === "number" && (typeof g.openedAt !== "number" || a.openedAt < g.openedAt)) g.openedAt = a.openedAt;
        if (a.emailed === false) g.held = true;
        groups.set(key, g);
    }
    for (const g of groups.values()) {
        const where = g.branches.length ? ` on ${g.branches.join(" and ")}` : "";
        lines.push(`Alarm: ${clip(g.text, 70)}${where}, ${since(g.openedAt, now)}${g.held ? ", mail not sent yet" : ""}`);
    }
    const list = Array.isArray(fixes?.fixes) ? fixes.fixes : [];
    for (const f of list) {
        const what = f.version ? `${f.version} ` : "";
        const scope = f.scope === "canary" ? " (Canary)" : "";
        if (f.state === "pending") lines.push(`Fix ready to publish: ${what}(${f.id}). Owner page, Publish.`);
        else if (f.state === "publishing") lines.push(`Fix publishing now: ${what}(${f.id})`);
        else if (["human", "failed", "stale"].includes(f.state)) lines.push(`Needs a person${scope}: ${clip(f.reason || f.id, 80)} (${f.target}, ${since(f.createdAt, now)})`);
        else if (f.state === "published" && now - (f.updatedAt ?? 0) < RECENT_MS && !/^drill-/.test(f.id)) lines.push(`Published: ${what}(${since(f.updatedAt, now).replace("since ", "")})`);
        else if (f.state === "merged" && now - (f.updatedAt ?? 0) < RECENT_MS) lines.push(`Fix on main${scope}: ${clip(f.branch || f.id, 60)}`);
    }
    // Went silent (silent.ts): paying first, as the relay sorts them.
    for (const r of Array.isArray(silent?.rows) ? silent.rows : []) {
        const who = `${r.kind === "buyer" ? "paying user" : r.kind === "promo" ? "promo user" : "user"} ${clip(r.plans, 30)}${r.payment ? ` (Dodo ${r.payment})` : ""}`;
        if (r.state === "silent") lines.push(`Went silent: ${who}, last seen ${r.lastSeen} on ${r.version}, ${appWords(r.app)}, ${OS_WORDS[r.os] ?? r.os}. Likely: ${clip(r.cause, 200)}`);
        else if (r.state === "back") lines.push(`Back: ${who} on ${r.backVersion ?? "?"}, ${appWords(r.backApp ?? "not reported yet")} (${since(r.endedAt, now).replace("since ", "")})`);
    }
    if (health && health.ok === false) lines.unshift("Relay health: NOT ok.");
    if (typeof health?.patchUnsent === "number" && health.patchUnsent > 0) lines.push(`Owner mails not sent yet: ${health.patchUnsent}`);
    if (lines.length === 0) return ["Subline owner page: all clear."];
    const head = ["Subline owner page:"];
    const room = MAX_LINES - head.length;
    if (lines.length > room) return [...head, ...lines.slice(0, room - 1), `... and ${lines.length - room + 1} more on the owner page.`];
    return [...head, ...lines];
}

async function getJson(url, token, signal) {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

async function main(argv) {
    const arg = name => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1] ?? null; };
    const now = Number(arg("--now") ?? Date.now());
    if (arg("--health") || arg("--fixes")) {
        const read = f => JSON.parse(readFileSync(f, "utf8"));
        return statusLines(read(arg("--health")), read(arg("--fixes")), now, arg("--silent") ? read(arg("--silent")) : null);
    }
    let token;
    try { token = readFileSync(join(homedir(), ".config", "subline", "admin-token"), "utf8").trim(); } catch { return [UNREACHABLE + " (no admin token file)"]; }
    if (!token) return [UNREACHABLE + " (no admin token file)"];
    const signal = AbortSignal.timeout(4_000);
    const [health, fixes, silent] = await Promise.all([getJson(`${RELAY}/admin/health`, token, signal), getJson(`${RELAY}/admin/fixes`, token, signal),
        getJson(`${RELAY}/admin/silent`, token, signal).catch(() => null)]);
    return statusLines(health, fixes, now, silent);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    // A hard stop well inside 5 s, whatever hangs.
    const stop = setTimeout(() => { console.log(UNREACHABLE); process.exit(0); }, 4_500);
    main(process.argv.slice(2)).then(
        lines => { clearTimeout(stop); console.log(lines.slice(0, MAX_LINES).join("\n")); process.exit(0); },
        () => { clearTimeout(stop); console.log(UNREACHABLE); process.exit(0); }
    );
}
