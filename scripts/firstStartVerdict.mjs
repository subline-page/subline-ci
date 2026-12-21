#!/usr/bin/env node
/**
 * ONE VERDICT for a run of discord-update-first-start.yml (its verdict job):
 * every case of every system (scripts/discordFirstStart.mjs --case, one
 * artifact first-start-<os>-<case> each) and the model's reading of what the
 * Discord update changed (scripts/discordHostCode.mjs decide, one artifact
 * host-reading-<os> each).
 *
 *   node scripts/firstStartVerdict.mjs <artifacts dir> > first-start-verdict.json
 *   env: SHA INSTALLER_TREE SRC_TREE REF CHANNEL OSES CASES WATCH_KEY BUILT
 *
 * A system PASSES only when EVERY case that was asked for passed (Subline in
 * the first start of the new Discord on that path) AND the reading names no
 * update path that changed and no case covers. Otherwise its result is the
 * worst one seen:
 *   FAIL          a case ran and the first start of the new Discord had no Subline;
 *   NOT-COVERED   the reading says this update changed a path no case exercises;
 *   CRASHED, SETUP-FAILED, NO-UPDATE, MISSING (a case left no verdict),
 *   JUDGE-FAILED  (the reading could not be had: a failed judge never passes).
 * A build that failed is SETUP-FAILED on every system asked for.
 *
 * The file keeps the fields the release gate reads (scripts/releaseGateFirstStart.mjs:
 * mac, win, macGuard, winGuard, pass, trees), so a release needs every case.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { CASES } from "./firstStartCases.mjs";

export const RANK = ["PASS", "JUDGE-FAILED", "MISSING", "NO-UPDATE", "OTHER-HOST", "PATH-NOT-RUN", "SETUP-FAILED", "CRASHED", "NOT-COVERED", "FAIL"];
const worst = results => results.reduce((w, r) => (RANK.indexOf(r) > RANK.indexOf(w) ? r : w), "PASS");
const known = r => (RANK.includes(r) ? r : "CRASHED");

/**
 * One system's result. `cases`: { <case>: verdict.json or null }, `asked`: the
 * case names asked for, `reading`: the decide output (or null when none came).
 */
export function systemResult({ asked, cases, reading }) {
    const byCase = {};
    for (const c of asked) byCase[c] = cases[c] ? known(cases[c].result) : "MISSING";
    let readingResult;
    let uncovered = [];
    // The update the cases ran: the old host and the newest at that time.
    const ranCase = Object.values(cases).find(x => x?.old && x?.latestAtPin);
    const otherUpdate = reading && ranCase && reading.old && reading.new && (reading.old !== ranCase.old || reading.new !== ranCase.latestAtPin);
    if (!reading) readingResult = "JUDGE-FAILED";
    else if (reading.result !== "READ") readingResult = "JUDGE-FAILED";
    else if (otherUpdate) readingResult = "JUDGE-FAILED";
    else {
        // A path the reading says must be exercised, or says changed, and no
        // asked case covers ("other": no case can). A changed path left out of
        // mustCover is still uncovered: the owner's rule is "a changed path no
        // run covers fails", not "a path the model chose to list".
        const changed = (reading.paths ?? []).filter(x => x?.changed === true).map(x => x.id);
        uncovered = [...new Set([...(reading.mustCover ?? []), ...changed])].filter(p => !asked.includes(p));
        readingResult = uncovered.length > 0 ? "NOT-COVERED" : "PASS";
    }
    return { result: worst([...Object.values(byCase), readingResult]), byCase, reading: readingResult, uncovered, otherUpdate: Boolean(otherUpdate) };
}

/** The whole verdict, from what the artifacts hold. `read(name, file)` returns parsed JSON or null. */
export function combine({ env, read }) {
    const oses = JSON.parse(env.OSES || "[]");
    const asked = JSON.parse(env.CASES || '["cold"]');
    const built = env.BUILT === "true";
    const v = {
        sha: env.SHA || null, installerTree: env.INSTALLER_TREE || null, srcTree: env.SRC_TREE || null, ref: env.REF || null, at: new Date().toISOString(),
        channel: env.CHANNEL, watchKey: env.WATCH_KEY || null, oses, cases: asked, built
    };
    for (const os of ["mac", "win"]) {
        if (!oses.includes(os)) {
            Object.assign(v, { [os]: "NOT-RUN", [`${os}Detail`]: null, [`${os}Guard`]: "NOT-RUN", [`${os}Cases`]: null });
            continue;
        }
        if (!built) {
            Object.assign(v, { [os]: "SETUP-FAILED", [`${os}Detail`]: { from: null, to: null, base: null, path: null, notes: ["the code under test did not build, so no Discord update was run"] }, [`${os}Guard`]: "MISSING", [`${os}Cases`]: null });
            continue;
        }
        const cases = Object.fromEntries(asked.map(c => [c, read(`first-start-${os}-${c}`, "verdict.json")]));
        const reading = read(`host-reading-${os}`, "reading.json");
        const s = systemResult({ asked, cases, reading });
        const cold = cases.cold ?? Object.values(cases).find(Boolean) ?? null;
        const notes = [];
        for (const c of asked) {
            const x = cases[c];
            if (s.byCase[c] !== "PASS") notes.push(`${c}: ${s.byCase[c]}${x?.notes?.length ? ` (${x.notes.join("; ").slice(0, 300)})` : ""}`);
        }
        if (s.reading === "JUDGE-FAILED") notes.push(s.otherUpdate ? `the model read ${reading.old} -> ${reading.new}, but the cases ran another update` : `the model's reading of the update could not be had${reading?.why ? `: ${reading.why}` : ""}`);
        if (s.uncovered.length) notes.push(`not covered: ${s.uncovered.map(p => `${p}${reading?.paths?.find(x => x.id === p)?.why ? ` (${reading.paths.find(x => x.id === p).why})` : ""}`).join("; ").slice(0, 600)}`);
        v[os] = s.result;
        v[`${os}Cases`] = s.byCase;
        v[`${os}Reading`] = reading ? { result: s.reading, summary: String(reading.summary ?? "").slice(0, 1200), mustCover: reading.mustCover ?? [], uncovered: s.uncovered } : { result: "JUDGE-FAILED" };
        v[`${os}Detail`] = { from: cold?.old ?? null, to: cold?.firstNew?.version ?? Object.values(cases).find(x => x?.firstNew)?.firstNew?.version ?? null, base: cold?.base ?? null, path: cold?.path ?? null, notes };
        v[`${os}Guard`] = asked.includes("cold") ? (cases.cold ? (cases.cold.guardResult || "MISSING") : "MISSING") : "NOT-RUN";
    }
    v.launcherToLauncher = v.mac === "PASS" && v.macDetail?.path === "launcher->launcher";
    // The release gate: Stable, both systems, EVERY case (a run that asked for
    // fewer never passes), both guards.
    const everyCase = CASES.every(c => asked.includes(c)) && ["mac", "win"].every(os => CASES.every(c => v[`${os}Cases`]?.[c] === "PASS"));
    v.pass = v.channel === "stable" && everyCase && v.mac === "PASS" && v.win === "PASS" && v.macGuard === "PASS" && v.winGuard === "PASS";
    return v;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    const dir = process.argv[2];
    const read = (name, file) => { try { return JSON.parse(readFileSync(join(dir, name, file), "utf8")); } catch { return null; } };
    process.stdout.write(JSON.stringify(combine({ env: process.env, read }), null, 2) + "\n");
}
