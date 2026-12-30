#!/usr/bin/env node
/**
 * The unit-test gate of a machine-made patch fix (patch-fix.yml, 2026-12-18).
 *
 * The same tests run on the code BEFORE the fix and on the code WITH it, on
 * the same base (the live release's tag for live, main for main). Only a test
 * that PASSED before and FAILS with the fix can refuse it:
 *   - a test that fails before never blocks (some assume macOS or Windows, or
 *     read Discord's live bundle, and fail on this Linux runner for the
 *     release too);
 *   - a newly failing test is run again up to RETRIES times (its file alone,
 *     one file at a time); a pass in any of them is a timing flake, not a
 *     failure (channelSync's debounce tests flake when files share the runner);
 *   - SUPERSEDED: a test file the base still has in an older form, which main
 *     has since rewritten, and whose main version passes on main, cannot
 *     block the live track: the old version pinned what a fix may change
 *     (0.2.15's upstreamPatchFixes test listed UPSTREAM_PATCH_FIXES exactly, so
 *     no fix to a Vencord patch could ever pass; main rewrote it in 419651e).
 *     Only with --main and a base other than main; every excused test is named.
 *
 * Usage:
 *   node scripts/testGate.mjs --old DIR --new DIR --vitest BIN [--main DIR --base-ref SHA] [--out FILE]
 *   node scripts/testGate.mjs --release --dir DIR --vitest BIN [--out FILE]
 *
 * --release (ci/public/workflows/release-publish.yml, 2026-12-19): a release
 * from main is GREEN or it does not go out. RELEASE_SUITES run once on DIR;
 * a failing test's file runs again alone up to RETRIES times (a pass there is
 * a timing flake, named in the result); a test still failing blocks. No "it
 * failed before too": nothing is excused. A suite's own vitest
 * (<suite>/node_modules/.bin/vitest) is used when it has one.
 * DIR: a checkout whose node_modules holds what the tests import. Prints one
 * line per finding; the JSON (--out) is { ok, pipeline, why, blocking, flaky,
 * excused, failingBefore, output }. Exit 0 when no test blocks, 1 when one
 * does, 2 when the tests could not run on the code before the fix (a pipeline
 * defect, never "the fix is wrong").
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const RETRIES = 3;

/** The suites, run from each checkout: where, and which files. */
export const SUITES = [
    { name: "plugin", cwd: "src/userplugins/vcTranslate", files: [] },
    { name: "patch", cwd: "installer", files: ["tests/checkPatches.test.ts", "tests/upstreamPatchFixes.test.ts"] }
];

/**
 * The release suites. Left out of the installer's, by file, the tests whose
 * inputs a CI checkout of the client code never has (the sparse checkout of
 * the public runner: no design/, site/, docs/ beyond release notes, relay/
 * beyond features.ts, .github/workflows): the website, the docs and the CI
 * files are checked where they live, and none of them is in a release.
 */
export const RELEASE_INSTALLER_EXCLUDE = [
    // The website (design/site/ and its deploy workflow): not in the checkout, not in a release.
    "site", "siteAutodeploy", "siteDemo", "sitePages", "siteTry",
    // The CI workflow files (ci/public/workflows/) and the relay's fixes.ts: the
    // tooling that makes a release, checked on every dev run, not shipped.
    "compat", "compatRepair", "patchCheckWorkflow", "patchFix", "publicCiWorkflows", "releasePublish", "vencordWatch",
    // docs/ (only release notes are in the checkout).
    "release028Docs", "copy"
].map(n => `**/tests/${n}.test.ts`);

export const RELEASE_SUITES = [
    { name: "plugin", cwd: "src/userplugins/vcTranslate", files: [], exclude: [] },
    { name: "installer", cwd: "installer", files: [], exclude: RELEASE_INSTALLER_EXCLUDE }
];

/** "installer/tests/x.test.ts" from an absolute path in any checkout. */
export const testFile = name => String(name ?? "").replace(/^.*\/(src|installer)\//, "$1/");

/** Every test of a vitest JSON report: "file > full name" → "passed" | "failed" | "skipped" | ...; null when unreadable. */
export function statuses(report) {
    if (!report || !Array.isArray(report.testResults)) return null;
    const out = new Map();
    for (const f of report.testResults) {
        const file = testFile(f.name);
        const asserts = Array.isArray(f.assertionResults) ? f.assertionResults : [];
        for (const a of asserts) out.set(`${file} > ${a.fullName ?? a.title}`, String(a.status));
        if (f.status === "failed" && asserts.length === 0) out.set(`${file} (did not load)`, "failed");
    }
    return out;
}

/** The failure messages of some tests in a report, for the fix agent. */
export function failureMessages(report, names) {
    const want = new Set(names);
    const out = [];
    for (const f of report?.testResults ?? []) {
        const file = testFile(f.name);
        for (const a of f.assertionResults ?? []) {
            const n = `${file} > ${a.fullName ?? a.title}`;
            if (want.has(n)) out.push(`${n}\n${(a.failureMessages ?? []).join("\n").split("\n").slice(0, 25).join("\n")}`);
        }
        if (want.has(`${file} (did not load)`)) out.push(`${file} (did not load)\n${String(f.message ?? "").split("\n").slice(0, 25).join("\n")}`);
    }
    return out.join("\n\n");
}

/**
 * The decision, pure. before/after: reports of the same suite on the code
 * before and with the fix; reruns: later reports of the fixed code (each
 * holding at least the newly failing tests). A test passed before and not
 * passed after is newly failing; one that passes in any rerun is flaky.
 */
export function decideTests({ before, after, reruns = [] }) {
    const b = statuses(before), a = statuses(after);
    if (b === null) return { ok: false, pipeline: true, why: "the tests could not run on the code before the fix", newly: [], flaky: [], failingBefore: [] };
    if (a === null) return { ok: false, pipeline: false, why: "the tests did not run with the fix (no report)", newly: [], flaky: [], failingBefore: [] };
    const passedBefore = [...b].filter(([, s]) => s === "passed").map(([n]) => n);
    const failingBefore = [...b].filter(([, s]) => s === "failed").map(([n]) => n).sort();
    let newly = passedBefore.filter(n => a.get(n) !== "passed");
    const flaky = [];
    for (const r of reruns) {
        const s = statuses(r);
        if (s === null) continue;
        for (const n of newly) if (s.get(n) === "passed") flaky.push(n);
        newly = newly.filter(n => s.get(n) !== "passed");
    }
    return { ok: newly.length === 0, pipeline: false, why: "", newly: newly.sort(), flaky: flaky.sort(), failingBefore };
}

/** Files of test names ("file > name"). */
export const filesOf = names => [...new Set(names.map(n => n.split(" > ")[0].replace(/ \(did not load\)$/, "")))];

/**
 * The release decision, pure: every test that failed in the full run and did
 * not pass in any rerun blocks; one that passed in a rerun is flaky.
 */
export function decideRelease({ report, reruns = [] }) {
    const s = statuses(report);
    if (s === null || s.size === 0) return { ok: false, why: "the tests did not run (no report)", failing: [], flaky: [] };
    let failing = [...s].filter(([, v]) => v === "failed").map(([n]) => n);
    const flaky = [];
    for (const r of reruns) {
        const t = statuses(r);
        if (t === null) continue;
        for (const n of failing) if (t.get(n) === "passed") flaky.push(n);
        failing = failing.filter(n => t.get(n) !== "passed");
    }
    return { ok: failing.length === 0, why: "", failing: failing.sort(), flaky: flaky.sort() };
}

export async function runReleaseGate({ dir, vitest, suites = RELEASE_SUITES, retries = RETRIES, log = console.log }) {
    const tmp = mkdtempSync(join(tmpdir(), "testgate-release-"));
    const result = { ok: true, why: "", failing: [], flaky: [], counts: {}, output: "" };
    for (const suite of suites) {
        const cwd = join(dir, suite.cwd);
        const own = join(cwd, "node_modules", ".bin", "vitest");
        const bin = existsSync(own) ? own : vitest;
        const excl = suite.exclude.flatMap(f => ["--exclude", f]);
        const first = runVitest(bin, cwd, suite.files, join(tmp, `${suite.name}.json`), excl);
        let d = decideRelease({ report: first.report });
        const all = statuses(first.report);
        result.counts[suite.name] = all ? { tests: all.size, failed: d.failing.length } : null;
        if (d.why) { result.ok = false; result.why ||= `${suite.name} tests: ${d.why}`; result.output += first.log.slice(-4000); continue; }
        const reruns = [];
        for (let i = 1; i <= retries && d.failing.length; i++) {
            log(`${suite.name}: ${d.failing.length} test(s) failed; run ${i} of ${retries} again, one file at a time`);
            const files = filesOf(d.failing).map(f => f.startsWith(`${suite.cwd}/`) ? f.slice(suite.cwd.length + 1) : f);
            reruns.push(runVitest(bin, cwd, files, join(tmp, `${suite.name}-again-${i}.json`), ["--no-file-parallelism"]).report);
            d = decideRelease({ report: first.report, reruns });
        }
        result.flaky.push(...d.flaky.map(t => `${suite.name}: ${t}`));
        if (d.failing.length) {
            result.ok = false;
            result.failing.push(...d.failing.map(t => `${suite.name}: ${t}`));
            result.output += failureMessages(reruns.at(-1) ?? first.report, d.failing) + "\n";
        }
    }
    for (const t of result.flaky) log(`flaky (failed in the full run, passed alone): ${t}`);
    for (const t of result.failing) log(`FAILS: ${t}`);
    log(result.ok ? `Every test passed (${Object.entries(result.counts).map(([k, v]) => `${k} ${v?.tests ?? "?"}`).join(", ")}).` : `Not green: ${result.why || `${result.failing.length} test(s) fail`}.`);
    result.output = result.output.slice(-12000);
    return result;
}

function runVitest(vitest, cwd, files, out, extra = []) {
    const r = spawnSync(vitest, ["run", ...files, "--reporter=default", "--reporter=json", `--outputFile.json=${out}`, ...extra], {
        cwd, encoding: "utf8", timeout: 20 * 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, CI: "true" }
    });
    let report = null;
    try { report = JSON.parse(readFileSync(out, "utf8")); } catch { report = null; }
    return { report, log: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

/** Did main rewrite this file after the base? */
function changedOnMain(mainDir, baseRef, file) {
    try { execFileSync("git", ["-C", mainDir, "diff", "--quiet", baseRef, "HEAD", "--", file]); return false; } catch { return true; }
}

export async function runGate({ oldDir, newDir, vitest, mainDir = null, baseRef = null, retries = RETRIES, log = console.log }) {
    const tmp = mkdtempSync(join(tmpdir(), "testgate-"));
    const result = { ok: true, pipeline: false, why: "", blocking: [], flaky: [], excused: [], failingBefore: [], output: "" };
    for (const suite of SUITES) {
        const o = runVitest(vitest, join(oldDir, suite.cwd), suite.files, join(tmp, `${suite.name}-before.json`));
        const n = runVitest(vitest, join(newDir, suite.cwd), suite.files, join(tmp, `${suite.name}-after.json`));
        let d = decideTests({ before: o.report, after: n.report });
        if (d.pipeline) { result.ok = false; result.pipeline = true; result.why = `${suite.name} tests: ${d.why}`; result.output += o.log.slice(-4000); continue; }
        if (!d.ok && d.why) { result.ok = false; result.why ||= `${suite.name} tests: ${d.why}`; result.output += n.log.slice(-4000); continue; }
        result.failingBefore.push(...d.failingBefore);
        const reruns = [];
        for (let i = 1; i <= retries && d.newly.length; i++) {
            log(`${suite.name}: ${d.newly.length} test(s) passed before the fix and fail with it; run ${i} of ${retries} again, one file at a time`);
            const files = filesOf(d.newly).map(f => f.startsWith(`${suite.cwd}/`) ? f.slice(suite.cwd.length + 1) : f);
            reruns.push(runVitest(vitest, join(newDir, suite.cwd), files, join(tmp, `${suite.name}-again-${i}.json`), ["--no-file-parallelism"]).report);
            d = decideTests({ before: o.report, after: n.report, reruns });
        }
        result.flaky.push(...d.flaky);
        let still = d.newly;
        if (still.length && mainDir && baseRef) {
            for (const file of filesOf(still)) {
                if (!changedOnMain(mainDir, baseRef, file)) continue;
                const rel = file.startsWith(`${suite.cwd}/`) ? file.slice(suite.cwd.length + 1) : file;
                const m = runVitest(vitest, join(mainDir, suite.cwd), [rel], join(tmp, `${suite.name}-main-${result.excused.length}.json`));
                const s = statuses(m.report);
                if (s && s.size > 0 && [...s.values()].every(v => v !== "failed")) {
                    const ex = still.filter(t => t.startsWith(`${file} `));
                    result.excused.push(...ex.map(t => `${t} (superseded: main rewrote ${file}, and main's version passes)`));
                    still = still.filter(t => !t.startsWith(`${file} `));
                }
            }
        }
        if (still.length) {
            result.ok = false;
            result.blocking.push(...still);
            result.output += failureMessages(reruns.at(-1) ?? n.report, still) + "\n";
        }
    }
    for (const t of result.failingBefore) log(`fails before the fix too (never blocks): ${t}`);
    for (const t of result.flaky) log(`flaky (passed again): ${t}`);
    for (const t of result.excused) log(`excused: ${t}`);
    for (const t of result.blocking) log(`BLOCKS: passed before the fix, fails with it (${retries} more runs): ${t}`);
    if (result.pipeline) log(`PIPELINE DEFECT: ${result.why}`);
    else log(result.ok ? "No test that passed before fails with the fix." : `${result.blocking.length || "The"} test(s) refuse the fix${result.why ? `: ${result.why}` : ""}.`);
    result.output = result.output.slice(-12000);
    return result;
}

async function main(argv) {
    const arg = name => { const i = argv.indexOf(name); return i === -1 ? null : argv[i + 1]; };
    if (argv.includes("--release")) {
        if (!arg("--dir") || !arg("--vitest")) { console.error("usage: testGate.mjs --release --dir DIR --vitest BIN [--out FILE]"); return 2; }
        const r = await runReleaseGate({ dir: resolve(arg("--dir")), vitest: resolve(arg("--vitest")) });
        if (arg("--out")) writeFileSync(arg("--out"), JSON.stringify(r, null, 2) + "\n");
        return r.ok ? 0 : 1;
    }
    if (!arg("--old") || !arg("--new") || !arg("--vitest")) { console.error("usage: testGate.mjs --old DIR --new DIR --vitest BIN [--main DIR --base-ref SHA] [--out FILE]"); return 2; }
    const r = await runGate({
        oldDir: resolve(arg("--old")), newDir: resolve(arg("--new")), vitest: resolve(arg("--vitest")),
        mainDir: arg("--main") ? resolve(arg("--main")) : null, baseRef: arg("--base-ref")
    });
    if (arg("--out")) writeFileSync(arg("--out"), JSON.stringify(r, null, 2) + "\n");
    return r.pipeline ? 2 : r.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(code => process.exit(code), e => { console.error(`testGate: the gate itself failed (a pipeline defect): ${e?.stack ?? e}`); process.exit(2); });
}

