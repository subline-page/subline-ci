/**
 * A release from main whose app does not change (ci/public/workflows/
 * release-publish.yml, scripts/releasePublish.mjs, owner decision 2026-12-19).
 * The worst cases, one test each (W1 ... W17). The publish itself
 * (scripts/publish-hotfix.sh: a cut-off upload, a re-run, a missing dev tag)
 * is tested in publishHotfix.test.ts; the store line in compat.test.ts; the
 * carried app taking the feed's mod in helper.test.ts.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { appInputsVerdict, isAppInput, liveRecheck, packageJsonDiffers, preflightVerdict } from "../../scripts/releasePublish.mjs";
import { decideRelease, RELEASE_SUITES } from "../../scripts/testGate.mjs";
import { firstStartDecision, isGateRun } from "../../scripts/releaseGateFirstStart.mjs";
import { cwsEnsure, cwsLine, revisionVersion } from "../../scripts/cwsPublish.mjs";
import { acquire, blockers, LOCK_STEP, type LockJob } from "../../scripts/publishLock.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "releasePublish.mjs");
const req = createRequire(import.meta.url);
const yaml = createRequire(req.resolve("electron-builder"))("js-yaml") as { load: (s: string) => any };
const SOURCE = readFileSync(join(ROOT, "ci", "public", "workflows", "release-publish.yml"), "utf8");
const WF = yaml.load(SOURCE);
/** The job "check" (holds no lock) and the job "publish" (the lock, the recheck, the publish, the RESULT). */
const CHECK: any[] = WF.jobs.check.steps;
const PUB: any[] = WF.jobs.publish.steps;
const STEPS: any[] = [...CHECK, ...PUB];
const step = (id: string) => STEPS.find(s => s.id === id)!;
/** The index of a step within its own job. */
const at = (id: string) => { const i = CHECK.findIndex(s => s.id === id); return i !== -1 ? i : PUB.findIndex(s => s.id === id); };
const RESULT = () => PUB.find(s => s.name === "RESULT")!;

const FEED = { product: "subline", pluginVersion: "0.2.16", buildId: "780c2a522bb4e39b", app: { version: "0.2.15" } };
const GO = { onMain: true, stamp: { version: "0.2.17", buildId: "884ba9973f973ce8" }, stampCurrent: true, feed: FEED, latest: "v0.2.16", wanted: null, notes: true };
const NOTICE = 'export const MIN_APP_VERSION = "0.2.4";\nexport const MIN_MAC_APP_VERSION = "0.2.12";\n';
const PKG = JSON.stringify({ name: "subline", version: "0.2.15", dependencies: { a: "1" } });

describe("preflight: the ref, the version, the live release", () => {
    it("a good ref on main, higher than the live one: go", () => {
        expect(preflightVerdict(GO)).toMatchObject({ kind: "go", version: "0.2.17", base: "0.2.16", appVersion: "0.2.15" });
    });
    it("W1 wrong ref / W2 a ref not on main: stop", () => {
        expect(preflightVerdict({ ...GO, onMain: false })).toMatchObject({ kind: "stop", why: "the ref is not a commit on main" });
    });
    it("W3 a version not higher than the live one: stop", () => {
        for (const v of ["0.2.16", "0.2.15", "0.1.99"]) {
            const r = preflightVerdict({ ...GO, stamp: { version: v, buildId: "aaaaaaaaaaaaaaaa" } });
            expect(r.kind, v).toBe("stop");
        }
        expect(preflightVerdict({ ...GO, stamp: { version: "0.2.15", buildId: "a" } }).why).toContain("not higher than the live 0.2.16");
    });
    it("W3b the version input disagrees with the ref (a typo guard): stop", () => {
        expect(preflightVerdict({ ...GO, wanted: "0.2.18" }).why).toBe("the ref is version 0.2.17, not 0.2.18");
    });
    it("W3c a stale stamp (the build id would lie): stop", () => {
        expect(preflightVerdict({ ...GO, stampCurrent: false }).why).toContain("stale");
    });
    it("W4 the live release is not the latest one: stop", () => {
        expect(preflightVerdict({ ...GO, latest: "v0.2.15" }).why).toBe("the latest release is v0.2.15, but the feed serves 0.2.16");
        expect(preflightVerdict({ ...GO, latest: "" }).kind).toBe("stop");
    });
    it("W6 release notes missing: stop", () => {
        expect(preflightVerdict({ ...GO, notes: false }).why).toBe("docs/release-notes/v0.2.17.md is missing or empty at the ref");
    });
    it("W11 the feed is not readable (network): stop, nothing assumed", () => {
        expect(preflightVerdict({ ...GO, feed: null }).why).toBe("the live feed could not be read");
        expect(preflightVerdict({ ...GO, feed: { ...FEED, app: undefined } }).kind).toBe("stop");
    });
    it("W13 re-dispatch after it went out: already published, nothing changes", () => {
        const live = { ...FEED, pluginVersion: "0.2.17", buildId: "884ba9973f973ce8" };
        expect(preflightVerdict({ ...GO, feed: live, latest: "v0.2.17" })).toMatchObject({ kind: "already", version: "0.2.17" });
    });
    it("W15 a patch fix took the version first (same version, other build): stop", () => {
        const live = { ...FEED, pluginVersion: "0.2.17", buildId: "1111111111111111" };
        expect(preflightVerdict({ ...GO, feed: live, latest: "v0.2.17" }).why).toBe("0.2.17 is live already with another build (1111111111111111, not 884ba9973f973ce8)");
    });
});

describe("W5 the app: a release that changes it stops", () => {
    const verdict = (changed: string[], over: Partial<Parameters<typeof appInputsVerdict>[0]> = {}) =>
        appInputsVerdict({ changed, pkg: { before: PKG, after: PKG }, notice: NOTICE, appVersion: "0.2.15", ...over });

    it("plugin, mod build, add-on, docs and relay changes are not app inputs", () => {
        const r = verdict(["src/userplugins/vcTranslate/index.ts", "installer/scripts/buildMod.mjs", "installer/packaging/browser/manifest.json",
            "installer/packaging/branding/x.ts", "installer/tests/a.test.ts", "docs/RELEASING.md", "relay/src/index.ts", "scripts/compat.mjs"]);
        expect(r).toMatchObject({ ok: true, inputs: [] });
    });
    it("every app input stops it, named", () => {
        for (const f of ["installer/src/main/index.ts", "installer/packaging/manifest.ts", "installer/packaging/entitlements.mac.plist", "installer/electron-builder.js",
            "installer/tsconfig.build.json", "installer/scripts/copyRenderer.mjs", "installer/pnpm-lock.yaml"]) {
            expect(isAppInput(f), f).toBe(true);
            expect(verdict([f]).ok, f).toBe(false);
        }
    });
    it("installer/package.json: the version alone is fine; anything else stops it", () => {
        expect(packageJsonDiffers(PKG, PKG.replace("0.2.15", "0.2.17"))).toBe(false);
        expect(verdict([], { pkg: { before: PKG, after: PKG.replace('"a":"1"', '"a":"2"') } }).ok).toBe(false);
        expect(packageJsonDiffers(PKG, null)).toBe(true);
    });
    it("a plugin that asks for a newer app than the carried one stops it", () => {
        const r = verdict([], { notice: NOTICE.replace('"0.2.12"', '"0.2.16"') });
        expect(r.ok).toBe(false);
        expect(r.problems.join(" ")).toContain("MIN_MAC_APP_VERSION is 0.2.16, above the carried app 0.2.15");
        expect(verdict([], { notice: "" }).ok).toBe(false);
    });

    it("the CLI on a real git history: the dev tag v<app version> is the base; the notice says why", () => {
        const d = mkdtempSync(join(tmpdir(), "subline-appinputs-"));
        const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: d, encoding: "utf8" });
        const put = (p: string, s: string) => { mkdirSync(join(d, p, ".."), { recursive: true }); writeFileSync(join(d, p), s); };
        git("init", "-q");
        put("installer/package.json", PKG); put("installer/src/main.ts", "1"); put("src/userplugins/vcTranslate/appNotice.ts", NOTICE);
        git("add", "-A"); git("commit", "-qm", "app"); git("tag", "v0.2.15");
        put("src/userplugins/vcTranslate/index.ts", "plugin"); put("installer/package.json", PKG.replace("0.2.15", "0.2.17"));
        git("add", "-A"); git("commit", "-qm", "plugin only");
        const feed = join(d, "feed.json"); writeFileSync(feed, JSON.stringify(FEED));
        const run = (ref: string, f = feed) => spawnSync("node", [SCRIPT, "app-inputs", "--repo", d, "--ref", ref, "--feed", f, "--out", join(d, "out.json")], { encoding: "utf8" });
        let r = run("HEAD");
        expect(r.stdout).toContain("nothing the app is built from changed since v0.2.15");
        expect(r.status).toBe(0);
        put("installer/src/main.ts", "2"); git("commit", "-qam", "app change");
        r = run("HEAD");
        expect(r.status).toBe(1);
        expect(r.stdout).toContain("this release changes the app; it needs the signed build on the owner Mac");
        expect(r.stdout).toContain("installer/src/main.ts");
        // A carried app whose dev tag is missing: no guess.
        const other = join(d, "feed2.json"); writeFileSync(other, JSON.stringify({ ...FEED, app: { version: "0.2.9" } }));
        r = run("HEAD~1", other);
        expect(r.status).toBe(1);
        expect(r.stdout).toContain("no tag v0.2.9");
    });
});

describe("preflight CLI on a real checkout (stamp, main, notes)", () => {
    it("a commit on main with notes goes; a side branch and a missing note stop it", () => {
        const d = mkdtempSync(join(tmpdir(), "subline-preflight-"));
        const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: d, encoding: "utf8" });
        mkdirSync(join(d, "scripts")); mkdirSync(join(d, "src", "userplugins", "vcTranslate"), { recursive: true });
        cpSync(join(ROOT, "scripts", "stampBuild.mjs"), join(d, "scripts", "stampBuild.mjs"));
        writeFileSync(join(d, "package.json"), JSON.stringify({ name: "x", version: "0.2.17" }));
        writeFileSync(join(d, "src", "userplugins", "vcTranslate", "index.ts"), "export default 1;\n");
        execFileSync("node", ["scripts/stampBuild.mjs"], { cwd: d });
        git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "c1");
        git("update-ref", "refs/remotes/origin/main", "HEAD");
        const feed = join(d, "feed.json"); writeFileSync(feed, JSON.stringify(FEED));
        const run = (ref: string) => spawnSync("node", [SCRIPT, "preflight", "--repo", d, "--rel", d, "--ref", ref, "--feed", feed, "--latest", "v0.2.16"], { encoding: "utf8" });
        expect(run("HEAD").stdout).toContain("docs/release-notes/v0.2.17.md is missing");
        mkdirSync(join(d, "docs", "release-notes"), { recursive: true });
        writeFileSync(join(d, "docs", "release-notes", "v0.2.17.md"), "notes\n");
        let r = run("HEAD");
        expect(r.stdout).toMatch(/^preflight: Subline 0\.2\.17 \(build [0-9a-f]{16}\) on top of the live 0\.2\.16; the app 0\.2\.15 is carried/);
        expect(r.status).toBe(0);
        git("checkout", "-qb", "side"); writeFileSync(join(d, "x"), "1"); git("add", "x"); git("commit", "-qm", "side");
        r = run("HEAD");
        expect(r.stdout).toContain("the ref is not a commit on main");
        expect(r.status).toBe(1);
        expect(run("deadbeef").stdout).toContain("not a commit on main");
    });
});

describe("W7 a red test stops it; a flake is named, not hidden", () => {
    const report = (rows: Array<[string, string]>) => ({ testResults: [{ name: "/x/installer/tests/a.test.ts", status: "passed", assertionResults: rows.map(([t, s]) => ({ title: t, fullName: t, status: s })) }] });
    it("a test that fails and fails again alone blocks", () => {
        const d = decideRelease({ report: report([["t1", "failed"], ["t2", "passed"]]), reruns: [report([["t1", "failed"]])] });
        expect(d).toMatchObject({ ok: false, failing: ["installer/tests/a.test.ts > t1"] });
    });
    it("a test that passes alone is a flake: named, and it does not block", () => {
        expect(decideRelease({ report: report([["t1", "failed"]]), reruns: [report([["t1", "passed"]])] })).toMatchObject({ ok: true, flaky: ["installer/tests/a.test.ts > t1"] });
    });
    it("no report (the tests did not run) or a file that did not load blocks", () => {
        expect(decideRelease({ report: null }).ok).toBe(false);
        expect(decideRelease({ report: { testResults: [{ name: "/x/installer/tests/b.test.ts", status: "failed", assertionResults: [] }] } }).failing).toEqual(["installer/tests/b.test.ts (did not load)"]);
    });
    it("the release suites are the plugin's and the installer's, with every exclusion named", () => {
        expect(RELEASE_SUITES.map(s => s.cwd)).toEqual(["src/userplugins/vcTranslate", "installer"]);
        expect(RELEASE_SUITES[0]!.exclude).toEqual([]);
        for (const e of RELEASE_SUITES[1]!.exclude) expect(e).toMatch(/^\*\*\/tests\/(site\w*|compat|compatRepair|patchCheckWorkflow|patchFix|publicCiWorkflows|releasePublish|vencordWatch|release028Docs|copy)\.test\.ts$/);
    });
});

describe("the workflow: every check before the first public change", () => {
    it("dispatch only, the ref and the version as inputs, never pasted into a script", () => {
        expect(Object.keys(WF.on)).toEqual(["workflow_dispatch"]);
        expect(Object.keys(WF.on.workflow_dispatch.inputs)).toEqual(["ref", "version", "dry_run"]);
        for (const s of STEPS) if (s.run) expect(s.run, s.name).not.toMatch(/\$\{\{\s*inputs\./);
    });
    it("W14/W16 one publish at a time with patch-fix-publish.yml, and none dropped: the lock, no concurrency group", () => {
        // A concurrency group keeps one pending run and cancels the older one silently (review 2026-12-19).
        expect(WF.concurrency).toBeUndefined();
        for (const j of Object.values(WF.jobs) as any[]) expect(j.concurrency).toBeUndefined();
        const other = yaml.load(readFileSync(join(ROOT, "ci", "public", "workflows", "patch-fix-publish.yml"), "utf8"));
        expect(other.concurrency).toBeUndefined();
        expect(step("lock").run).toContain("node scripts/publishLock.mjs");
        expect(RESULT().env.WHY).toContain("steps.lock.outputs.why");
    });
    it("the checks run in order, each only after the one before passed; the publish only after all", () => {
        const check = ["pre", "app", "first_start_start", "tools", "build", "tests", "patches", "boot", "release_gate", "first_start", "files"];
        const publish = ["get", "rebuild", "recheck", "patches_again", "publish"];
        for (const chain of [check, publish]) for (let i = 1; i < chain.length; i++) {
            expect(at(chain[i]!), chain[i]).toBeGreaterThan(at(chain[i - 1]!));
            expect(step(chain[i]!).if, chain[i]).toContain(`steps.${chain[i - 1]}.outcome == 'success'`);
        }
        expect(step("app").if).toContain("steps.pre.outputs.kind == 'go'");
        // The publish job starts only from a check job that handed over checked files.
        expect(WF.jobs.check.outputs.ready).toBe("${{ steps.files.outcome == 'success' && 'true' || '' }}");
        expect(step("get").if).toBe("needs.check.outputs.ready == 'true'");
        // Nothing before the publish holds a token that can write anything public.
        for (const s of [...CHECK, ...PUB.slice(0, at("publish"))]) expect(JSON.stringify(s.env ?? {}), s.name).not.toMatch(/PUBLISH_TOKEN|CWS_/);
    });
    it("W17 the build uses the zip it boots: one FILES folder, the add-on zip required, notes required", () => {
        const b = step("build").run as string;
        expect(b).toContain('modRelease.mjs --out "$FILES"');
        expect(b).toContain('cp "installer/build/web/subline-chromium-$VERSION.zip" "$FILES/"');
        expect(b).toContain('cp "docs/release-notes/v$VERSION.md" "$FILES/notes.md"');
        expect(step("boot").run).toContain('unzip -q "$FILES/subline-chromium-$VERSION.zip"');
    });
    it("W7 the tests step runs the strict release gate and the typecheck", () => {
        expect(step("tests").run).toContain("node scripts/testGate.mjs --release");
        expect(step("tests").run).toContain("npx tsc --noEmit");
    });
    it("W9 the store step runs after the feed and cannot fail the release; W10 its secrets reach only it", () => {
        expect(at("cws")).toBeGreaterThan(at("publish"));
        expect(step("cws").if).toContain("steps.publish.outcome == 'success'");
        expect(Object.keys(step("cws").env)).toEqual(expect.arrayContaining(["CWS_CLIENT_ID", "CWS_CLIENT_SECRET", "CWS_REFRESH_TOKEN", "CWS_PUBLISHER_ID"]));
        expect(SOURCE.match(/secrets\.CWS_/g)).toHaveLength(4);
        expect(step("cws").run).toContain("store-upload.yml tries again by itself every hour");
    });
    it("the publish is publish-hotfix.sh, labelled a release from main; a dry run publishes nothing", () => {
        expect(step("publish").env.RELEASE_KIND).toBe("release from main");
        expect(step("publish").run).toContain("DRY_RUN=1 bash scripts/publish-hotfix.sh");
        expect(step("cws").if).toContain("inputs.dry_run != true");
    });
});

/** Runs one step's script as the runner does (bash -e), with GITHUB_OUTPUT read back. */
function runStep(script: string, d: string, env: Record<string, string>) {
    const out = join(d, "out"); writeFileSync(out, "");
    const r = spawnSync("bash", ["-e", "-c", script], { cwd: d, encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(d, "summary"), GITHUB_WORKSPACE: d, RUNNER_TEMP: d, ...env } });
    const outputs: Record<string, string> = Object.fromEntries(readFileSync(out, "utf8").split("\n").filter(Boolean).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    return { status: r.status, stdout: r.stdout, outputs };
}

describe("W8 the boot check, run as the runner runs it (a fake Discord)", () => {
    /** codes: per channel, the exit codes of successive tries (0 pass, 1 fail, 2 could not tell). */
    function boot(codes: Record<string, number[]>, env: Record<string, string> = {}) {
        const d = mkdtempSync(join(tmpdir(), "subline-relboot-"));
        for (const x of ["files", "boot", "z"]) mkdirSync(join(d, x));
        writeFileSync(join(d, "z", "manifest.json"), "{}");
        execFileSync("zip", ["-q", "-r", join(d, "files", "subline-chromium-0.2.17.zip"), "."], { cwd: join(d, "z") });
        writeFileSync(join(d, "codes.json"), JSON.stringify(codes));
        writeFileSync(join(d, "boot", "bootCheck.mjs"), `import fs from "node:fs";
const a = process.argv.slice(2); const ch = a[a.indexOf("--channel") + 1];
const f = ${JSON.stringify(join(d, "codes.json"))}; const c = JSON.parse(fs.readFileSync(f, "utf8"));
fs.appendFileSync(${JSON.stringify(join(d, "calls"))}, a.join(" ") + "\\n");
const code = c[ch].shift(); fs.writeFileSync(f, JSON.stringify(c)); process.exit(code);`);
        const r = runStep(step("boot").run, d, { FILES: join(d, "files"), VERSION: "0.2.17", SUBLINE_CI_INSTALL: "i", SUBLINE_CI_CODE: "c", ...env });
        let calls: string[] = [];
        try { calls = readFileSync(join(d, "calls"), "utf8").trim().split("\n"); } catch { /* none */ }
        return { ...r, calls };
    }

    it("all three channels pass: green, each with --translate --require-relay", () => {
        const r = boot({ stable: [0], ptb: [0], canary: [0] });
        expect(r.status).toBe(0);
        expect(r.calls).toHaveLength(3);
        for (const c of r.calls) expect(c).toMatch(/--channel (stable|ptb|canary) --label candidate --translate --require-relay/);
    });
    it("Discord fails on ONE channel: stop, that channel named", () => {
        const r = boot({ stable: [0], ptb: [1], canary: [0] });
        expect(r.status).not.toBe(0);
        expect(r.outputs.why).toBe("Discord does not start or translate with this add-on on: ptb.");
    });
    it("W12 the relay or Discord down (could not tell, twice): stop", () => {
        const r = boot({ stable: [2, 2], ptb: [0], canary: [0] });
        expect(r.status).not.toBe(0);
        expect(r.outputs.why).toContain("could not tell on: stable");
    });
    it("could not tell once, then a pass: green", () => {
        expect(boot({ stable: [2, 0], ptb: [0], canary: [0] }).status).toBe(0);
    });
    it("the CI secrets missing: stop before any boot", () => {
        const r = boot({ stable: [0], ptb: [0], canary: [0] }, { SUBLINE_CI_CODE: "" });
        expect(r.status).not.toBe(0);
        expect(r.calls).toEqual([]);
        expect(r.outputs.why).toContain("SUBLINE_CI_INSTALL and SUBLINE_CI_CODE are not set");
    });
});

describe("the RESULT line says what happened, in every case", () => {
    const result = (env: Record<string, string>) =>
        runStep(RESULT().run, mkdtempSync(join(tmpdir(), "subline-res-")), { DRY: "false", ...env }).stdout.trim();

    it("published, with the store's line", () => {
        expect(result({ PUBLISH: "success", VERSION: "0.2.17", BUILD: "b", BASE: "0.2.16", APP_VERSION: "0.2.15", CWS_LINE: "Chrome Web Store: add-on 0.2.17 uploaded and submitted (PENDING_REVIEW)." }))
            .toBe("RESULT: published Subline 0.2.17 (build b) on top of 0.2.16. Feed, GitHub release with the add-on zip and the app 0.2.15 files carried, plugin source, dev tag. Chrome Web Store: add-on 0.2.17 uploaded and submitted (PENDING_REVIEW).");
    });
    it("stopped by a check: the reason", () => {
        expect(result({ WHY: "the ref is not a commit on main" })).toBe("RESULT: not published: the ref is not a commit on main");
    });
    it("W13 already published: the store's state is named (never 'nothing changed')", () => {
        expect(result({ KIND: "already", ALREADY_OUTCOME: "success", VERSION: "0.2.17", BUILD: "b", CWS_LINE: "Chrome Web Store: 0.2.17 is in review already (nothing sent)." }))
            .toBe("RESULT: already published. Subline 0.2.17 (build b) is live. Chrome Web Store: 0.2.17 is in review already (nothing sent).");
        expect(result({ KIND: "already", ALREADY_OUTCOME: "success", VERSION: "0.2.17", BUILD: "b" })).not.toContain("nothing changed");
    });
    it("a dry run", () => {
        expect(result({ PUBLISH: "success", DRY: "true", VERSION: "0.2.17", BUILD: "b", DRY_STEPS: "5" })).toBe("RESULT: dry run passed. Subline 0.2.17 (build b): every check passed; publish printed 5 public steps and ran none.");
    });
});

// ---------------------------------------------------------------------------
// Review 2026-12-19 (the fixes R1 ... R9). Each test was red on the code before.
// ---------------------------------------------------------------------------

/** A folder with fake tools on PATH: gh (logs, answers from files) and the scripts a step calls. */
function bench(scripts: Record<string, string> = {}) {
    const d = mkdtempSync(join(tmpdir(), "subline-relbench-"));
    mkdirSync(join(d, "bin")); mkdirSync(join(d, "scripts"));
    writeFileSync(join(d, "bin", "gh"), `#!/bin/bash
echo "gh $*" >> "${d}/gh.log"
case "$1 $2" in
  "workflow run") exit \${FAKE_DISPATCH_RC:-0};;
  "run list") cat "${d}/runs.json" 2>/dev/null || echo '[]'; exit 0;;
  "api -X") rc=\${FAKE_RERUN_RC:-0}; [ "$rc" = 0 ] && echo x >> "${d}/posts"; exit $rc;;
  "api "*) node -e 'const fs = require("fs"); const [f, posts] = process.argv.slice(1);
    // api.json: a list of run objects answered in turn (the last one stays); without it: attempt 1 + the re-runs posted, completed.
    let l = null; try { l = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    if (Array.isArray(l)) { const r = l.length > 1 ? l.shift() : l[0]; fs.writeFileSync(f, JSON.stringify(l)); console.log(JSON.stringify(r)); }
    else { let n = 0; try { n = fs.readFileSync(posts, "utf8").split("\\n").filter(Boolean).length; } catch {} console.log(JSON.stringify({ run_attempt: 1 + n, status: "completed" })); }' "${d}/api.json" "${d}/posts"; exit $?;;
  "release view") cat "${d}/latest.txt"; exit $?;;
esac
exit 9
`);
    chmodSync(join(d, "bin", "gh"), 0o755);
    for (const [n, c] of Object.entries(scripts)) writeFileSync(join(d, "scripts", n), c);
    const ghLog = () => { try { return readFileSync(join(d, "gh.log"), "utf8"); } catch { return ""; } };
    return { d, env: { PATH: `${join(d, "bin")}:${process.env.PATH}` }, ghLog };
}
/** A fake releaseGateFirstStart.mjs: PASS or STOP per call, from the list in gate.json. */
const FAKE_GATE = (d: string) => `import fs from "node:fs";
const f = ${JSON.stringify(join(d, "gate.json"))}; const l = JSON.parse(fs.readFileSync(f, "utf8")); const r = l.shift(); fs.writeFileSync(f, JSON.stringify(l));
if (r === "pass") { console.log("first-start gate: PASS (x run 1)"); process.exit(0); }
console.error("first-start gate: STOP: " + r); process.exit(1);`;
/** A fake firstStartRetry.mjs: "retry" or "stop: why" per call, from retry.json (none left: stop). */
const FAKE_RETRY = (d: string) => `import fs from "node:fs";
const f = ${JSON.stringify(join(d, "retry.json"))}; let l = []; try { l = JSON.parse(fs.readFileSync(f, "utf8")); } catch {} const r = l.shift() ?? "stop: nothing to re-run"; fs.writeFileSync(f, JSON.stringify(l));
fs.appendFileSync(${JSON.stringify(join(d, "retry.log"))}, process.argv.slice(2).join(" ") + "\\n");
if (r === "retry") { console.log("first-start retry: run 5 (attempt 1): mac tray never got a runner (cancelled, runner 0, no step): re-run"); process.exit(0); }
console.error("first-start retry: run 5: " + r.replace(/^stop: ?/, "")); process.exit(1);`;

/** Every update path passed on both systems (since 0.2.19 the gate needs them all). */
const EVERY_CASE = {
    cases: ["cold", "running", "tray", "killed"],
    macCases: { cold: "PASS", running: "PASS", tray: "PASS", killed: "PASS" },
    winCases: { cold: "PASS", running: "PASS", tray: "PASS", killed: "PASS" }
};

describe("R1 the desktop first start: the same gate as a release from the owner's Mac", () => {
    const want = { installerTree: "i".repeat(40), srcTree: "s".repeat(40) };
    const v = (over: Record<string, unknown> = {}) => ({ sha: "abc", installerTree: want.installerTree, srcTree: want.srcTree, channel: "stable", watchKey: null, oses: ["mac", "win"], pass: true, mac: "PASS", win: "PASS", macGuard: "PASS", winGuard: "PASS", ...EVERY_CASE, ...over });
    it("a pass for exactly these trees, both systems, both guards, Stable: PASS", () => {
        expect(firstStartDecision([{ repo: "r", run: 1, v: v() }], want).ok).toBe(true);
    });
    it("missing: stop", () => {
        expect(firstStartDecision([], want)).toMatchObject({ ok: false });
        expect(firstStartDecision([], want).line).toContain("no passing run of discord-update-first-start.yml for this code");
    });
    it("red, or 'could not tell' (MISSING, INCONCLUSIVE), or a guard not run: stop, named", () => {
        for (const over of [{ pass: false, win: "FAIL" }, { pass: false, mac: "MISSING" }, { pass: false, win: "INCONCLUSIVE" }, { pass: false, winGuard: "MISSING" }]) {
            const d = firstStartDecision([{ repo: "r", run: 7, v: v(over) }], want);
            expect(d.ok, JSON.stringify(over)).toBe(false);
            expect(d.line).toContain("r run 7 (the newest for this code) tested it and did not pass");
        }
        // pass:true alone is not trusted: every field must say PASS.
        expect(firstStartDecision([{ repo: "r", run: 1, v: v({ macGuard: "FAIL" }) }], want).ok).toBe(false);
        expect(firstStartDecision([{ repo: "r", run: 1, v: v({ channel: "canary" }) }], want).ok).toBe(false);
    });
    it("every update path must have passed on both systems: a verdict from before the cases, with fewer, or with one not PASS stops (review of 7b78ff0, item 7)", () => {
        for (const over of [{ cases: undefined, macCases: undefined, winCases: undefined }, { cases: ["cold"] }, { winCases: { ...EVERY_CASE.winCases, tray: "PATH-NOT-RUN" } }]) {
            const d = firstStartDecision([{ repo: "r", run: 9, v: v(over) }], want);
            expect(d.ok, JSON.stringify(over)).toBe(false);
            expect(d.line).toContain("every update path (cold, running, tray, killed) must pass on both systems");
        }
    });
    it("a pass for other trees never counts", () => {
        expect(firstStartDecision([{ repo: "r", run: 1, v: v({ srcTree: "x".repeat(40) }) }], want).ok).toBe(false);
        expect(firstStartDecision([{ repo: "r", run: 1, v: v({ installerTree: "x".repeat(40) }) }], want).ok).toBe(false);
    });
    it("the gate runs before any public step; the job starts the first-start run itself when none passed", () => {
        // first_start is in the job "check"; the publish job needs it and starts only from its handed-over files.
        expect(CHECK.findIndex(s => s.id === "first_start")).toBeGreaterThan(-1);
        expect(PUB.findIndex(s => s.id === "first_start")).toBe(-1);
        expect(WF.jobs.publish.needs).toBe("check");
        expect(step("files").if).toBe("steps.first_start.outcome == 'success'");
        expect(step("first_start_start").env.FIRST_START_REPO).toBe("${{ github.repository }}");
        expect(WF.jobs.check.permissions.actions).toBe("write");
    });
    it("8: the re-run of case jobs that got no runner: the pure decision decides, the run's own token re-runs, the job has time for it", () => {
        const run = step("first_start").run as string;
        expect(run).toContain('node scripts/firstStartRetry.mjs --run "$run" --reruns "$reruns"');
        expect(run).toContain('gh api -X POST "repos/$GH_REPO/actions/runs/$run/rerun-failed-jobs"');
        // The gate is asked again after every re-run, and its STOP is the reason when no re-run is allowed.
        expect(run.indexOf("node scripts/firstStartRetry.mjs")).toBeGreaterThan(run.indexOf("node scripts/releaseGateFirstStart.mjs"));
        expect(step("first_start").env.GH_TOKEN).toBe("${{ github.token }}");
        // The first wait (90), then 2 re-runs of 5 + 90 minutes, and the other checks before it.
        expect(WF.jobs.check["timeout-minutes"]).toBeGreaterThanOrEqual(90 + 2 * 95 + 30);
        expect(WF.jobs.check["timeout-minutes"]).toBeLessThanOrEqual(360);
    });

    const start = (gate: string[], env: Record<string, string> = {}) => {
        const b = bench();
        writeFileSync(join(b.d, "scripts", "releaseGateFirstStart.mjs"), FAKE_GATE(b.d));
        writeFileSync(join(b.d, "gate.json"), JSON.stringify(gate));
        const r = runStep(step("first_start_start").run, b.d, { ...b.env, SHA: "a".repeat(40), ...env });
        return { ...r, gh: b.ghLog() };
    };
    it("8a: a passing run exists: nothing is started", () => {
        const r = start(["pass"]);
        expect(r.status).toBe(0);
        expect(r.outputs.have).toBe("true");
        expect(r.gh).toBe("");
    });
    it("8a: none passed: discord-update-first-start.yml starts for the ref, Stable, both systems", () => {
        const r = start(["no passing run"]);
        expect(r.status).toBe(0);
        expect(r.outputs.have).toBe("false");
        expect(r.gh).toContain(`gh workflow run discord-update-first-start.yml -f code_ref=${"a".repeat(40)} -f channel=stable -f oses=["mac","win"] -f strict=false`);
    });
    it("8a: the start is refused: stop", () => {
        const r = start(["no passing run"], { FAKE_DISPATCH_RC: "1" });
        expect(r.status).not.toBe(0);
        expect(r.outputs.why).toContain("could not be started");
    });

    const wait = (gate: string[], runs: unknown[], since: string, more: { retry?: string[]; api?: unknown[]; env?: Record<string, string> } = {}) => {
        const b = bench();
        writeFileSync(join(b.d, "scripts", "releaseGateFirstStart.mjs"), FAKE_GATE(b.d));
        writeFileSync(join(b.d, "scripts", "firstStartRetry.mjs"), FAKE_RETRY(b.d));
        writeFileSync(join(b.d, "gate.json"), JSON.stringify(gate));
        writeFileSync(join(b.d, "runs.json"), JSON.stringify(runs));
        if (more.retry) writeFileSync(join(b.d, "retry.json"), JSON.stringify(more.retry));
        if (more.api) writeFileSync(join(b.d, "api.json"), JSON.stringify(more.api));
        const r = runStep(step("first_start").run, b.d, { ...b.env, SHA: "a".repeat(40), HAVE: "false", SINCE: since, GH_REPO: "o/r", RERUN_WAIT_S: "0", POLL_S: "0", ...more.env });
        const read = (f: string) => { try { return readFileSync(join(b.d, f), "utf8"); } catch { return ""; } };
        return { ...r, gh: b.ghLog(), posts: read("posts").split("\n").filter(Boolean).length, retryCalls: read("retry.log").trim().split("\n").filter(Boolean) };
    };
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const done = { databaseId: 5, displayTitle: `first start stable ${"a".repeat(40)}`, status: "completed", createdAt: now };
    it("8: the started run passed: go", () => {
        expect(wait(["pass"], [done], now).status).toBe(0);
    });
    it("8: the started run was red or could not tell: stop, with the gate's words", () => {
        const r = wait(["github run 5 tested this code and did not pass: stable, macOS PASS (guard PASS), Windows MISSING (guard MISSING)"], [done], now);
        expect(r.status).not.toBe(0);
        expect(r.outputs.why).toContain("Windows MISSING");
    });
    const MISSING = "o/r run 5 (the newest for this code) tested it and did not pass: stable, macOS MISSING (guard PASS), Windows PASS (guard PASS)";
    it("8: a macOS case job got no runner: only the failed jobs of that run are re-run, then the newest attempt passes: go", () => {
        // Right after the POST the old attempt still shows as completed: that is not the re-run finishing.
        const api = [{ run_attempt: 1, status: "completed" }, { run_attempt: 1, status: "completed" }, { run_attempt: 2, status: "queued" }, { run_attempt: 2, status: "completed" }];
        const r = wait([MISSING, "pass"], [done], now, { retry: ["retry"], api });
        expect(r.status).toBe(0);
        expect(r.gh).toContain("gh api -X POST repos/o/r/actions/runs/5/rerun-failed-jobs");
        expect(r.posts).toBe(1);
        expect(r.retryCalls).toEqual(["--run 5 --reruns 0"]);
        expect(r.stdout).toContain("first start run 5 attempt 2 completed");
    });
    it("8: a case that ran and did not pass stops at once: no re-run", () => {
        const r = wait(["o/r run 5 (the newest for this code) tested it and did not pass: stable, macOS FAIL (guard PASS), Windows PASS (guard PASS)"], [done], now,
            { retry: ["stop: a real result, not re-run: mac tray: FAIL"] });
        expect(r.status).not.toBe(0);
        expect(r.posts).toBe(0);
        expect(r.gh).not.toContain("rerun-failed-jobs");
        expect(r.outputs.why).toContain("macOS FAIL");
        expect(r.outputs.why).toContain("a real result, not re-run: mac tray: FAIL");
    });
    it("8: no runner again and again: at most the re-runs the decision allows, then stop with 'could not tell'", () => {
        const r = wait([MISSING, MISSING, MISSING, MISSING], [done], now, { retry: ["retry", "retry", "retry", "stop: mac tray got no runner after 3 re-run(s): could not tell"] });
        expect(r.status).not.toBe(0);
        expect(r.posts).toBe(3);
        expect(r.retryCalls).toEqual(["--run 5 --reruns 0", "--run 5 --reruns 1", "--run 5 --reruns 2", "--run 5 --reruns 3"]);
        expect(r.outputs.why).toContain("macOS MISSING");
        expect(r.outputs.why).toContain("got no runner after 3 re-run(s): could not tell");
    });
    it("8: a re-run that turns red stops (the newest attempt decides)", () => {
        const red = "o/r run 5 (the newest for this code) tested it and did not pass: stable, macOS FAIL (guard PASS), Windows PASS (guard PASS)";
        const r = wait([MISSING, red], [done], now, { retry: ["retry", "stop: a real result, not re-run: mac tray: FAIL"] });
        expect(r.status).not.toBe(0);
        expect(r.posts).toBe(1);
        expect(r.outputs.why).toContain("macOS FAIL");
    });
    it("8: the re-run is refused, or never finishes: stop, nothing published", () => {
        const refused = wait([MISSING, "pass"], [done], now, { retry: ["retry"], env: { FAKE_RERUN_RC: "1" } });
        expect(refused.status).not.toBe(0);
        expect(refused.outputs.why).toContain("could not be re-run");
        const stuck = wait([MISSING, "pass"], [done], now, { retry: ["retry"], api: [{ run_attempt: 1, status: "completed" }, { run_attempt: 2, status: "in_progress" }], env: { RERUN_MAX_S: "0" } });
        expect(stuck.status).not.toBe(0);
        expect(stuck.outputs.why).toContain("Re-run 1 of first-start run 5 did not finish within 90 minutes");
        // The old attempt that still shows completed never counts as the re-run.
        const old = wait([MISSING, "pass"], [done], now, { retry: ["retry"], api: [{ run_attempt: 1, status: "completed" }], env: { RERUN_MAX_S: "0" } });
        expect(old.status).not.toBe(0);
        expect(old.outputs.why).toContain("did not finish within 90 minutes");
    });
    it("8: the run never finished in time, or never appeared: stop, 'could not tell'", () => {
        const old = "2026-01-01T00:00:00Z";
        const r = wait(["pass"], [{ ...done, status: "in_progress", createdAt: old }], old);
        expect(r.status).not.toBe(0);
        expect(r.outputs.why).toContain("did not finish within 90 minutes");
        // A run of another ref is not this one.
        const r2 = wait(["pass"], [{ ...done, displayTitle: "first start stable bbbb", createdAt: old }], old);
        expect(r2.outputs.why).toContain("state: none");
    });
});

describe("R2 a re-dispatch after the release went out finishes the store and the patch check", () => {
    it("the store and the patch check run after an 'already' too", () => {
        expect(step("cws").if).toContain("steps.already.outcome == 'success'");
        const pc = STEPS.find(s => s.name === "The patch check, on the new live release")!;
        expect(pc.if).toContain("steps.already.outcome == 'success'");
        expect(step("cws").run).toContain("cwsPublish.mjs --ensure");
        // The already path fetches the live release's own zip for the store.
        expect(step("already").run).toContain("/download/$tag/subline-chromium-$VERSION.zip");
    });

    const env = { CWS_CLIENT_ID: "cid", CWS_CLIENT_SECRET: "csec", CWS_REFRESH_TOKEN: "rt", CWS_PUBLISHER_ID: "pub" };
    const zip = (() => { const d = mkdtempSync(join(tmpdir(), "subline-cws2-")); writeFileSync(join(d, "a.zip"), "PK"); return join(d, "a.zip"); })();
    const store = (status: unknown, statusCode = 200) => {
        const calls: string[] = [];
        const fetchFn = (async (url: string) => {
            calls.push(url);
            const body = url.includes("oauth2") ? { access_token: "at" } : url.endsWith(":fetchStatus") ? status
                : url.endsWith(":upload") ? { uploadState: "SUCCEEDED", crxVersion: "0.2.17" } : { state: "PENDING_REVIEW" };
            return new Response(JSON.stringify(body), { status: url.endsWith(":fetchStatus") ? statusCode : 200 });
        }) as unknown as typeof fetch;
        return { calls, fetchFn };
    };
    const ch = (v: string) => ({ distributionChannels: [{ deployPercentage: 100, crxVersion: v }] });
    it("the store has it published already: nothing is sent", async () => {
        const s = store({ publishedItemRevisionStatus: ch("0.2.17") });
        const r = await cwsEnsure({ zip, version: "0.2.17", item: "i", env, fetchFn: s.fetchFn });
        expect(r).toMatchObject({ state: "already", where: "published" });
        expect(s.calls.some(c => c.includes(":upload") || c.includes(":publish"))).toBe(false);
        expect(cwsLine(r, "0.2.17")).toBe("Chrome Web Store: 0.2.17 is published already (nothing sent).");
    });
    it("in review already (submitted): nothing is sent, the line says in review", async () => {
        const s = store({ publishedItemRevisionStatus: ch("0.2.16"), submittedItemRevisionStatus: { state: "PENDING_REVIEW", ...ch("0.2.17") } });
        const r = await cwsEnsure({ zip, version: "0.2.17", item: "i", env, fetchFn: s.fetchFn });
        expect(r).toMatchObject({ state: "already", where: "in review" });
        expect(s.calls.some(c => c.includes(":upload"))).toBe(false);
    });
    it("an OLDER version is still in review: nothing is sent, queued for the hourly run", async () => {
        const s = store({ publishedItemRevisionStatus: ch("0.2.16"), submittedItemRevisionStatus: { state: "PENDING_REVIEW", ...ch("0.2.17") } });
        const r = await cwsEnsure({ zip, version: "0.2.18", item: "i", env, fetchFn: s.fetchFn });
        expect(r).toMatchObject({ state: "queued", crxVersion: "0.2.17" });
        expect(s.calls.some(c => c.includes(":upload") || c.includes(":publish"))).toBe(false);
        expect(cwsLine(r, "0.2.18")).toContain("0.2.17 is still in Google's review, so 0.2.18 waits");
    });
    it("an older version was rejected (no longer in review): it uploads", async () => {
        const s = store({ publishedItemRevisionStatus: ch("0.2.16"), submittedItemRevisionStatus: { state: "REJECTED", ...ch("0.2.16") } });
        const r = await cwsEnsure({ zip, version: "0.2.17", item: "i", env, fetchFn: s.fetchFn, sleep: async () => {} });
        expect(r.state).toBe("submitted");
    });
    it("the store is behind (a run cut off before its store step): it uploads", async () => {
        const s = store({ publishedItemRevisionStatus: ch("0.2.16") });
        const r = await cwsEnsure({ zip, version: "0.2.17", item: "i", env, fetchFn: s.fetchFn, sleep: async () => {} });
        expect(r.state).toBe("submitted");
        expect(s.calls.some(c => c.endsWith(":upload"))).toBe(true);
    });
    it("the store's status cannot be read: failed, nothing sent blind", async () => {
        const s = store({ error: { message: "boom" } }, 500);
        const r = await cwsEnsure({ zip, version: "0.2.17", item: "i", env, fetchFn: s.fetchFn });
        expect(r.state).toBe("failed");
        expect(s.calls.some(c => c.includes(":upload"))).toBe(false);
    });
    it("the highest version of a revision; junk is ignored", () => {
        expect(revisionVersion({ distributionChannels: [{ crxVersion: "0.2.9" }, { crxVersion: "0.2.17" }, { crxVersion: "x" }] })).toBe("0.2.17");
        expect(revisionVersion(undefined)).toBeNull();
    });
    it("cut off by a timeout after the release went up: never 'not published'", () => {
        const d = mkdtempSync(join(tmpdir(), "subline-res-"));
        writeFileSync(join(d, "publish.log"), "== 0. Checks\n== 1. The app files\n== 2. Source\n== 3. Release\n");
        const r = runStep(RESULT().run, d, { DRY: "false", PUBLISH: "cancelled", VERSION: "0.2.17" });
        expect(r.stdout).toContain("RESULT: publish did NOT finish (cancelled");
        expect(r.stdout).toContain("Dispatch again with the same ref");
        expect(r.stdout).not.toContain("not published");
    });
});

describe("R3 the publish step's real wiring: a STOP on stderr is caught and reported for what it is", () => {
    const publish = (fake: string) => {
        const b = bench({ "publish-hotfix.sh": fake });
        const p = runStep(step("publish").run, b.d, { ...b.env, GH_PUBLISH: "x", DRY: "false", VERSION: "0.2.17", BASE: "0.2.16" });
        const res = runStep(RESULT().run, b.d, { DRY: "false", PUBLISH: p.status === 0 ? "success" : "failure", PUBLISH_WHY: p.outputs.why ?? "", VERSION: "0.2.17", BUILD: "b", BASE: "0.2.16", APP_VERSION: "0.2.15" });
        return { p, line: res.stdout.trim() };
    };
    it("a step-0 STOP (nothing public yet): the step fails, and RESULT says not published, with the reason", () => {
        const { p, line } = publish(`echo "== 0. Checks (nothing is changed yet)"; echo "STOP: the latest release is v0.2.18, not v0.2.16" >&2; exit 1`);
        expect(p.status).not.toBe(0);
        expect(p.outputs.why).toBe("STOP: the latest release is v0.2.18, not v0.2.16");
        expect(line).toBe("RESULT: not published: the publish stopped before any public change (STOP: the latest release is v0.2.18, not v0.2.16). Dispatch again once that is fixed.");
    });
    it("a STOP after the source went out: did NOT finish, dispatch again", () => {
        const { p, line } = publish(`echo "== 0."; echo "== 2. Source"; echo "STOP: the upload failed" >&2; exit 1`);
        expect(p.status).not.toBe(0);
        expect(line).toContain("RESULT: publish did NOT finish (failure: STOP: the upload failed)");
    });
    it("a clean run: published", () => {
        const { p, line } = publish(`echo "== 0."; echo "== 2. Source"; echo published`);
        expect(p.status).toBe(0);
        expect(line).toMatch(/^RESULT: published Subline 0\.2\.17/);
    });
});

describe("R4 the publish lock: one at a time, none dropped (ordered by the lock job's start, never the run's)", () => {
    const job = (run: number, started: string, lock: string, conclusion: string | null = null, status = "in_progress"): LockJob =>
        ({ run, job: run * 10, status, started_at: started, lock: { status: lock, conclusion }, workflow: "x.yml" });
    it("a job that holds the lock blocks everyone; of the waiting ones, the one that started first goes first", () => {
        const holder = job(1, "2026-12-19T10:30:00Z", "completed", "success");
        const a = job(2, "2026-12-19T10:00:00Z", "in_progress"), b = job(3, "2026-12-19T10:00:00Z", "in_progress"), c = job(4, "2026-12-19T10:05:00Z", "in_progress");
        // A holder blocks even a job that started before it.
        expect(blockers([holder, a], a).map(j => j.run)).toEqual([1]);
        // Waiting jobs: started_at, then job id. Total, so two never wait for each other.
        expect(blockers([a, b, c], c).map(j => j.run)).toEqual([2, 3]);
        expect(blockers([a, b], b).map(j => j.run)).toEqual([2]);
        expect(blockers([a, b], a)).toEqual([]);
    });
    it("no one waits for a finished job, a queued one, one before its lock step, or a lock step that failed or was skipped (a drill)", () => {
        const me = job(9, "2026-12-19T11:00:00Z", "in_progress");
        for (const other of [job(1, "2026-12-19T10:00:00Z", "completed", "success", "completed"), job(2, "2026-12-19T10:00:00Z", "queued", null, "queued"),
            job(3, "2026-12-19T10:00:00Z", "queued"), job(4, "2026-12-19T10:00:00Z", "completed", "failure"), job(5, "2026-12-19T10:00:00Z", "completed", "skipped")]) {
            expect(blockers([other, me], me), JSON.stringify(other)).toEqual([]);
        }
    });
    it("a GitHub Re-run (old run created_at, new jobs) is ordered by its new job's start", () => {
        // Run 1 was created long ago; its re-run's lock job started after run 2's.
        const rerun = job(1, "2026-12-19T12:00:00Z", "in_progress"), two = job(2, "2026-12-19T11:00:00Z", "in_progress");
        expect(blockers([rerun, two], two)).toEqual([]);
        expect(blockers([rerun, two], rerun).map(j => j.run)).toEqual([2]);
    });

    /** A fake clock and a world that changes with it: list() answers from `at(t)`. */
    const world = (at: (t: number) => LockJob[] | Error) => {
        let t = 0; const sleeps: number[] = []; let calls = 0;
        const run = (meRun: number, o: Partial<Parameters<typeof acquire>[0]> = {}) => acquire({
            list: async () => { calls++; const r = at(t); if (r instanceof Error) throw r; return r; },
            meRun, sleep: async ms => { sleeps.push(ms); t += ms; }, now: () => t, log: () => {}, ...o
        });
        return { run, time: () => t, sleeps, calls: () => calls };
    };
    const MIN = 60_000;
    it("H release dispatched at T0, autofix at T0+20 min: the autofix passes the lock at once while the release is still checking", async () => {
        // At T0+20 the release's run is active, but its job "check" has no lock step, and its job "publish" has not started.
        // list() holds lock jobs only: the release has none yet.
        const autofix = job(2, "2026-12-19T10:20:00Z", "in_progress");
        const w = world(() => [autofix]);
        expect(await w.run(2)).toEqual({ ok: true, why: null });
        // Only the second look (60 s, its lock step still running) before it goes: no wait for the release's checks.
        expect(w.time()).toBe(60_000);
    });
    it("H the release's publish job, when it gets there, waits while the autofix publishes, then goes", async () => {
        const autofixHolds = job(2, "2026-12-19T10:20:00Z", "completed", "success");
        const release = job(1, "2026-12-19T11:00:00Z", "in_progress");
        // The autofix publishes for 12 minutes, then its job ends.
        const w = world(t => t < 12 * MIN ? [autofixHolds, release] : [release]);
        expect(await w.run(1)).toEqual({ ok: true, why: null });
        expect(w.time()).toBeGreaterThanOrEqual(12 * MIN);
        expect(w.time()).toBeLessThan(14 * MIN);
    });
    it("M it looks about every 60 s, never every 30 s", async () => {
        const w = world(t => t < 3 * MIN ? [job(1, "a", "completed", "success"), job(2, "b", "in_progress")] : [job(2, "b", "in_progress")]);
        await w.run(2);
        expect(w.sleeps.filter(ms => ms === 60_000).length).toBeGreaterThanOrEqual(3);
        expect(w.sleeps.every(ms => ms === 60_000)).toBe(true);
    });
    it("an earlier run that never ends: a STOP with a reason, never a silent drop", async () => {
        const w = world(() => [job(1, "a", "completed", "success"), job(2, "b", "in_progress")]);
        const r = await w.run(2, { maxMs: 30 * MIN });
        expect(r.ok).toBe(false);
        expect(r.why).toContain("another publish run is still running after 30 minutes (x.yml 1)");
    });
    it("M GitHub's API failing: retried with a growing pause until the limit (not 10 tries), then a STOP; never a blind publish", async () => {
        // 15 failures in a row, then it answers: the old lock stopped after 10.
        let n = 0;
        const w = world(() => (++n <= 15 ? new Error("HTTP 502") : [job(2, "b", "in_progress")]));
        expect(await w.run(2, { maxMs: 24 * 60 * MIN })).toEqual({ ok: true, why: null });
        const pauses = w.sleeps.slice(0, 5);
        expect(pauses).toEqual([60_000, 120_000, 240_000, 300_000, 300_000]);
        // Failing for good: a STOP at the limit, with the reason.
        const w2 = world(() => new Error("HTTP 502"));
        const r = await w2.run(2, { maxMs: 30 * MIN });
        expect(r.ok).toBe(false);
        expect(r.why).toContain("could not read the runs (HTTP 502), for 30 minutes");
        expect(w2.time()).toBeGreaterThanOrEqual(30 * MIN);
    });
    it("M this run missing from the list (GitHub lists it a moment late): retried, not a stop", async () => {
        let n = 0;
        const w = world(() => (++n <= 3 ? [] : [job(2, "b", "in_progress")]));
        expect(await w.run(2)).toEqual({ ok: true, why: null });
    });
    it("a job that shows up during the second look is waited for", async () => {
        const me = job(2, "2026-12-19T10:00:05Z", "in_progress");
        const early = job(1, "2026-12-19T10:00:00Z", "in_progress");
        // First look: only me. 15 s later: a job that started before me is waiting too; it then takes the lock and ends.
        const w = world(t => t === 0 ? [me] : t < 2 * MIN ? [early, me] : [me]);
        expect(await w.run(2)).toEqual({ ok: true, why: null });
        expect(w.time()).toBeGreaterThan(15_000);
    });
});

describe("H the release holds the lock only for its publish; it never publishes over an autofix", () => {
    it("two jobs: check holds no lock; publish takes it after its rebuild, before the recheck, the patch check and the publish", () => {
        expect(Object.keys(WF.jobs)).toEqual(["check", "publish"]);
        expect(WF.jobs.publish.needs).toBe("check");
        expect(WF.jobs.publish.if).toBe("always()");
        expect(CHECK.some(s => String(s.run ?? "").includes("publishLock"))).toBe(false);
        expect(CHECK.some(s => s.name === LOCK_STEP)).toBe(false);
        expect(step("lock").name).toBe(LOCK_STEP);
        expect(at("lock")).toBeGreaterThan(at("rebuild"));
        for (const id of ["recheck", "patches_again", "publish", "cws"]) expect(at(id), id).toBeGreaterThan(at("lock"));
        expect(step("recheck").if).toContain("steps.lock.outcome == 'success'");
        // The patch-fix publish takes the same lock, by the same step name.
        const pf = yaml.load(readFileSync(join(ROOT, "ci", "public", "workflows", "patch-fix-publish.yml"), "utf8"));
        expect(pf.jobs.publish.steps.find((s: any) => s.id === "lock").name).toBe(LOCK_STEP);
    });
    it("the patch check runs again under the lock, the same check as in the check job", () => {
        const norm = (r: string) => r.trim();
        expect(norm(step("patches_again").run)).toBe(norm(step("patches").run));
        expect(step("patches_again").if).toBe("steps.recheck.outcome == 'success'");
        expect(step("publish").if).toBe("steps.patches_again.outcome == 'success'");
        expect(RESULT().env.WHY).toContain("steps.patches_again.outputs.why");
    });
    it("recheck, pure: an autofix that went out meanwhile stops it, with 'bump the version'", () => {
        const base = { latest: "v0.2.16", version: "0.2.17", build: "884ba9973f973ce8", base: "0.2.16" };
        expect(liveRecheck({ ...base, feed: FEED })).toEqual({ kind: "go", why: null });
        const autofix = { ...FEED, pluginVersion: "0.2.17", buildId: "1111111111111111" };
        const r = liveRecheck({ ...base, feed: autofix, latest: "v0.2.17" });
        expect(r.kind).toBe("stop");
        expect(r.why).toBe("another release went out while this run checked (live now 0.2.17, latest release v0.2.17; this run was built on 0.2.16). Nothing was published. Bump the version above 0.2.17 and dispatch again.");
        expect(liveRecheck({ ...base, feed: { ...FEED, pluginVersion: "0.2.18", buildId: "2222222222222222" }, latest: "v0.2.18" }).why).toContain("Bump the version above 0.2.18");
        // The latest release moved but the feed did not (yet): stop too.
        expect(liveRecheck({ ...base, feed: FEED, latest: "v0.2.17" }).kind).toBe("stop");
        expect(liveRecheck({ ...base, feed: null }).why).toContain("could not be read just before the publish");
        // This very release is out already (another run of the same ref): go, publish-hotfix finishes the rest.
        expect(liveRecheck({ ...base, feed: { ...FEED, pluginVersion: "0.2.17", buildId: "884ba9973f973ce8" }, latest: "v0.2.17" }).kind).toBe("go");
    });
    it("the recheck step, run as the runner runs it, and the RESULT: an autofix went out, so not published, bump and dispatch again", () => {
        const b = bench();
        mkdirSync(join(b.d, "gate"));
        cpSync(SCRIPT, join(b.d, "scripts", "releasePublish.mjs"));
        cpSync(join(ROOT, "scripts", "compat.mjs"), join(b.d, "scripts", "compat.mjs"));
        const feed = join(b.d, "live.json");
        writeFileSync(feed, JSON.stringify({ ...FEED, pluginVersion: "0.2.17", buildId: "1111111111111111" }));
        writeFileSync(join(b.d, "latest.txt"), "v0.2.17\n");
        const env = { ...b.env, FEED_URL: `file://${feed}`, VERSION: "0.2.17", BUILD: "884ba9973f973ce8", BASE: "0.2.16" };
        const r = runStep(step("recheck").run, b.d, env);
        expect(r.status).not.toBe(0);
        expect(r.outputs.why).toContain("Bump the version above 0.2.17 and dispatch again.");
        const res = runStep(RESULT().run, b.d, { DRY: "false", PUBLISH: "skipped", WHY: r.outputs.why!, VERSION: "0.2.17" });
        expect(res.stdout.trim()).toBe("RESULT: not published: another release went out while this run checked (live now 0.2.17, latest release v0.2.17; this run was built on 0.2.16). Nothing was published. Bump the version above 0.2.17 and dispatch again.");
        // Still the live release it built on: go.
        writeFileSync(feed, JSON.stringify(FEED)); writeFileSync(join(b.d, "latest.txt"), "v0.2.16\n");
        expect(runStep(step("recheck").run, b.d, env).status).toBe(0);
    });
    it("a dry run never takes the lock (it never delays an autofix), and still runs every check", () => {
        expect(step("lock").if).toContain("inputs.dry_run != true");
        expect(step("recheck").if).toContain("(inputs.dry_run && steps.lock.outcome == 'skipped')");
    });
});

describe("L a drill never delays a real autofix; the patch-fix lock wait ends before the relay starts it again", () => {
    const pf = yaml.load(readFileSync(join(ROOT, "ci", "public", "workflows", "patch-fix-publish.yml"), "utf8"));
    const pfSteps: any[] = pf.jobs.publish.steps;
    const lockStep = pfSteps.find(s => s.id === "lock");
    it("a drill skips the lock; its checks still run", () => {
        expect(lockStep.if).toBe("env.DRILL != 'true'");
        expect(pfSteps.find(s => s.id === "draft").if).toBe("steps.lock.outcome == 'success' || (env.DRILL == 'true' && steps.lock.outcome == 'skipped')");
    });
    it("the lock's limit and the whole run end before PUBLISH_RETRY_MS (relay/src/fixes.ts)", () => {
        const m = readFileSync(join(ROOT, "relay", "src", "fixes.ts"), "utf8").match(/export const PUBLISH_RETRY_MS = ([\d_ *]+);/);
        const retryMs = m![1]!.replace(/_/g, "").split("*").map(x => Number(x.trim())).reduce((a, b) => a * b, 1);
        expect(retryMs).toBe(7_200_000);
        const lockMin = Number(String(lockStep.run).match(/--max-minutes (\d+)/)![1]);
        expect(lockMin * 60_000).toBeLessThan(retryMs);
        expect(pf.jobs.publish["timeout-minutes"] * 60_000).toBeLessThan(retryMs);
    });
});

describe("L the desktop first start: the newest verdict wins; the started run is found despite clock skew", () => {
    const want = { installerTree: "i".repeat(40), srcTree: "s".repeat(40) };
    const v = (over: Record<string, unknown> = {}) => ({ sha: "abc", installerTree: want.installerTree, srcTree: want.srcTree, channel: "stable", watchKey: null, oses: ["mac", "win"], pass: true, mac: "PASS", win: "PASS", macGuard: "PASS", winGuard: "PASS", ...EVERY_CASE, ...over });
    it("a newer red beats an older pass, in any order and across repos", () => {
        const older = { repo: "a", run: 1, at: "2026-12-19T10:00:00Z", v: v() };
        const newer = { repo: "b", run: 2, at: "2026-12-19T12:00:00Z", v: v({ pass: false, win: "FAIL" }) };
        for (const list of [[older, newer], [newer, older]]) {
            const d = firstStartDecision(list, want);
            expect(d.ok).toBe(false);
            expect(d.line).toContain("b run 2 (the newest for this code)");
        }
        // And a newer pass beats an older red.
        expect(firstStartDecision([{ ...older, v: v({ pass: false, mac: "FAIL" }) }, { ...newer, v: v() }], want).ok).toBe(true);
    });
    it("8a: the time it waits from is two minutes early (the runner's clock may run ahead of GitHub's)", () => {
        const b = bench();
        writeFileSync(join(b.d, "scripts", "releaseGateFirstStart.mjs"), FAKE_GATE(b.d));
        writeFileSync(join(b.d, "gate.json"), JSON.stringify(["no passing run"]));
        const before = Date.now();
        const r = runStep(step("first_start_start").run, b.d, { ...b.env, SHA: "a".repeat(40) });
        expect(r.status).toBe(0);
        const since = Date.parse(r.outputs.since!);
        expect(since).toBeLessThanOrEqual(before - 110_000);
        expect(since).toBeGreaterThanOrEqual(before - 130_000);
    });
    it("8: only a run whose title names the exact full sha counts", () => {
        const b = bench();
        writeFileSync(join(b.d, "scripts", "releaseGateFirstStart.mjs"), FAKE_GATE(b.d));
        writeFileSync(join(b.d, "gate.json"), JSON.stringify(["pass"]));
        const old = "2026-01-01T00:00:00Z";
        writeFileSync(join(b.d, "runs.json"), JSON.stringify([{ databaseId: 5, displayTitle: `first start stable ${"a".repeat(39)}`, status: "completed", createdAt: old }]));
        const r = runStep(step("first_start").run, b.d, { ...b.env, SHA: "a".repeat(40), HAVE: "false", SINCE: old });
        expect(r.outputs.why).toContain("state: none");
    });
});

// ---------------------------------------------------------------------------
// Review of 0cb4373 (2026-12-19). Each test was red on the code before.
// ---------------------------------------------------------------------------

describe("M2 only release-gate first-start runs count (never a host-watch run)", () => {
    const want = { installerTree: "i".repeat(40), srcTree: "s".repeat(40) };
    const gate = (over: Record<string, unknown> = {}) => ({ sha: "abc", installerTree: want.installerTree, srcTree: want.srcTree, channel: "stable", watchKey: null, oses: ["mac", "win"], pass: true, mac: "PASS", win: "PASS", macGuard: "PASS", winGuard: "PASS", ...EVERY_CASE, ...over });
    const pass = { repo: "a", run: 1, at: "2026-12-19T10:00:00Z", v: gate() };
    it("a newer host-watch run for the same code (one system, often PTB or Canary, pass always false) never stops a release", () => {
        const watches = [
            gate({ watchKey: "stable-win-1.0.9280", oses: ["win"], pass: false, mac: "NOT-RUN", macGuard: "NOT-RUN" }),
            gate({ watchKey: "canary-mac-0.0.900", channel: "canary", oses: ["mac"], pass: false, win: "NOT-RUN", winGuard: "NOT-RUN" }),
            gate({ watchKey: "ptb-mac-0.0.300", channel: "ptb", oses: ["mac"], pass: false, mac: "FAIL", win: "NOT-RUN" })
        ];
        for (const [i, v] of watches.entries()) {
            const d = firstStartDecision([pass, { repo: "a", run: 10 + i, at: "2026-12-19T12:00:00Z", v }], want);
            expect(d.ok, JSON.stringify(v)).toBe(true);
            expect(d.line).toContain("a run 1");
        }
    });
    it("not a gate run: a watch key, not Stable, or not both systems", () => {
        for (const over of [{ watchKey: "k" }, { channel: "ptb" }, { oses: ["mac"] }, { oses: ["win"] }, { oses: undefined }]) {
            expect(isGateRun(gate(over)), JSON.stringify(over)).toBe(false);
            expect(firstStartDecision([{ ...pass, v: gate(over) }], want).ok, JSON.stringify(over)).toBe(false);
        }
        expect(isGateRun(gate())).toBe(true);
        // A newer red GATE run still beats an older pass.
        expect(firstStartDecision([pass, { repo: "a", run: 2, at: "2026-12-19T12:00:00Z", v: gate({ pass: false, win: "FAIL" }) }], want).ok).toBe(false);
    });
});

describe("M1 a lock that gives up is retryable, and the release holds the lock for under 20 minutes", () => {
    const pf = yaml.load(readFileSync(join(ROOT, "ci", "public", "workflows", "patch-fix-publish.yml"), "utf8"));
    const tell = (pf.jobs.publish.steps as any[]).find(s => s.name === "Tell the relay");
    /** Runs "Tell the relay" as the runner does, with a fake patchFix.mjs and a fake curl (refuses the kinds in FAKE_REFUSE). */
    const report = (env: Record<string, string>) => {
        const b = bench({ "patchFix.mjs": `const a = process.argv; process.stdout.write(JSON.stringify({ kind: a[a.indexOf("--kind") + 1], reason: a[a.indexOf("--reason") + 1] }));` });
        // A fake curl as the step calls it: -o (the answer), -w '%{http_code}' (printed). FAKE_REFUSE: HTTP 400
        // for those kinds; FAKE_NET: not reached (000, exit 7); FAKE_5XX: HTTP 503.
        writeFileSync(join(b.d, "bin", "curl"), `#!/bin/bash
cat > /dev/null
o=/dev/null
while [ $# -gt 0 ]; do case "$1" in --data-binary) f="\${2#@}";; -o) o="$2";; esac; shift; done
body=$(cat "$f"); echo "$body" >> "\${0%/bin/curl}/posted.log"
kind=$(printf '%s' "$body" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).kind))')
case ",\${FAKE_NET:-}," in *",$kind,"*) echo "curl: (7) Failed to connect" >&2; printf 000; exit 7;; esac
case ",\${FAKE_5XX:-}," in *",$kind,"*) echo '{"ok":false}' > "$o"; printf 503; exit 0;; esac
case ",\${FAKE_REFUSE:-}," in *",$kind,"*) echo '{"ok":false,"error":"bad event"}' > "$o"; printf 400; exit 0;; esac
echo '{"ok":true}' > "$o"; printf 200
`);
        chmodSync(join(b.d, "bin", "curl"), 0o755);
        const r = runStep(tell.run, b.d, { ...b.env, CANDIDATE: "live-0.2.17-123", WATCH_REPORT_SECRET: "s", OK: "false", TRACK: "patch", RELAY_FIX_URL: "http://relay.invalid/v1/watch/fix", DRILL: "false", ...env });
        let posted: Array<{ kind: string; reason: string }> = [];
        try { posted = readFileSync(join(b.d, "posted.log"), "utf8").trim().split("\n").map(l => JSON.parse(l)); } catch { /* none */ }
        return { status: r.status, posted };
    };
    const STOP = "another publish run is still running after 30 minutes (release-publish.yml 7). Nothing was published; dispatch again.";
    it("the lock gave up: the relay is told publish-busy (the fix stays pending and is started again), never publish-failed", () => {
        const r = report({ LOCK_OUTCOME: "failure", LOCK_KIND: "busy", LOCK_WHY: STOP, FAILED: STOP });
        expect(r.status).toBe(0);
        expect(r.posted).toEqual([{ kind: "publish-busy", reason: STOP }]);
    });
    it("a relay from before publish-busy refuses it: publish-failed is sent instead, as before", () => {
        const r = report({ LOCK_OUTCOME: "failure", LOCK_KIND: "busy", LOCK_WHY: STOP, FAILED: STOP, FAKE_REFUSE: "publish-busy" });
        expect(r.status).toBe(0);
        expect(r.posted.map(p => p.kind)).toEqual(["publish-busy", "publish-failed"]);
    });
    it("LOW b (review of 61e8444): the relay not reached, or a 5xx, is never a refusal: busy is not downgraded to failed, the step fails", () => {
        const fakes: Record<string, string>[] = [{ FAKE_NET: "publish-busy" }, { FAKE_5XX: "publish-busy" }];
        for (const fake of fakes) {
            const r = report({ LOCK_OUTCOME: "failure", LOCK_KIND: "busy", LOCK_WHY: STOP, FAILED: STOP, ...fake });
            expect(r.status, JSON.stringify(fake)).not.toBe(0);
            expect(r.posted.map(p => p.kind), JSON.stringify(fake)).toEqual(["publish-busy"]);
        }
    });
    it("LOW d (review of 61e8444): a broken lock (a crash, a missing env) is publish-failed with its reason, never publish-busy", () => {
        const why = "The publish lock is broken: GITHUB_REPOSITORY, GITHUB_RUN_ID and GH_TOKEN are needed";
        for (const kind of ["broken", ""]) {
            const r = report({ LOCK_OUTCOME: "failure", LOCK_KIND: kind, LOCK_WHY: why, FAILED: why });
            expect(r.status).toBe(0);
            expect(r.posted).toEqual([{ kind: "publish-failed", reason: why }]);
        }
    });
    it("LOW d: the lock step says busy only when publishLock printed 'lock: busy'; a STOP without it, or a crash, is broken", () => {
        const lockStep = (pf.jobs.publish.steps as any[]).find(s => s.id === "lock");
        const run = (script: string) => {
            const b = bench({ "publishLock.mjs": script });
            return runStep(lockStep.run, b.d, b.env);
        };
        const busy = run(`console.log("lock: STOP: ${STOP}"); console.log("lock: busy"); process.exit(1);`);
        expect(busy.status).not.toBe(0);
        expect(busy.outputs).toEqual({ kind: "busy", why: STOP });
        const env = run(`console.log("lock: STOP: GITHUB_REPOSITORY, GITHUB_RUN_ID and GH_TOKEN are needed"); process.exit(1);`);
        expect(env.outputs).toEqual({ kind: "broken", why: "The publish lock is broken: GITHUB_REPOSITORY, GITHUB_RUN_ID and GH_TOKEN are needed" });
        const crash = run(`throw new Error("boom");`);
        expect(crash.status).not.toBe(0);
        expect(crash.outputs.kind).toBe("broken");
        expect(crash.outputs.why).toContain("The publish lock is broken");
        const go = run(`console.log("lock: go");`);
        expect(go.status).toBe(0);
        expect(go.outputs).toEqual({});
    });
    it("LOW d: acquire marks only a lock still held by another run as busy; runs it cannot read for the whole wait are broken", async () => {
        const me: LockJob = { run: 2, job: 2, status: "in_progress", started_at: "2026-12-19T10:00:05Z", lock: { status: "in_progress", conclusion: null } };
        const holder: LockJob = { run: 1, job: 1, status: "in_progress", started_at: "2026-12-19T09:00:00Z", lock: { status: "completed", conclusion: "success" } };
        const go = (list: () => Promise<LockJob[]>) => { let t = 0; return acquire({ list, meRun: 2, maxMs: 10 * 60_000, sleep: async ms => { t += ms; }, now: () => t, log: () => {} }); };
        expect(await go(async () => [holder, me])).toMatchObject({ ok: false, busy: true });
        expect(await go(async () => { throw new Error("HTTP 500"); })).toMatchObject({ ok: false, busy: false });
        expect(await go(async () => [holder])).toMatchObject({ ok: false, busy: false });
    });
    it("any other report the relay refuses still fails the step (the relay was not told)", () => {
        const r = report({ LOCK_OUTCOME: "success", FAILED: "publish-hotfix.sh stopped", FAKE_REFUSE: "publish-failed" });
        expect(r.status).not.toBe(0);
        expect(r.posted.map(p => p.kind)).toEqual(["publish-failed"]);
    });
    it("a lock that gives up fails its step for real (no step continue-on-error), so the jobs API never shows it held", () => {
        expect(step("lock")["continue-on-error"]).toBeUndefined();
        expect((pf.jobs.publish.steps as any[]).find(s => s.id === "lock")["continue-on-error"]).toBeUndefined();
        // The runs stay green (job-level), and the reports still run.
        expect(WF.jobs.publish["continue-on-error"]).toBe(true);
        expect(pf.jobs.publish["continue-on-error"]).toBe(true);
        expect(RESULT().if).toBe("always()");
        expect(tell.if).toBe("always()");
    });
    it("each step under the release's lock has a timeout; they add up to under 20 minutes", () => {
        const under = PUB.slice(at("lock") + 1).filter(s => s.name !== "RESULT");
        for (const s of under) expect(s["timeout-minutes"], s.name).toBeGreaterThan(0);
        const go = under.filter(s => s.id !== "already").reduce((n, s) => n + s["timeout-minutes"], 0);
        const already = under.filter(s => ["already", "cws", "patch_check"].includes(s.id)).reduce((n, s) => n + s["timeout-minutes"], 0);
        expect(go).toBeLessThan(20);
        expect(already).toBeLessThan(20);
    });
    it("after 'go' the lock looks once more a minute later (its step still running), so a job GitHub listed late is seen", async () => {
        const job = (run: number, started: string): LockJob => ({ run, job: run, status: "in_progress", started_at: started, lock: { status: "in_progress", conclusion: null } });
        const me = job(2, "2026-12-19T10:00:05Z"), late = job(1, "2026-12-19T10:00:00Z");
        let t = 0; const seen: number[] = [];
        // The jobs API lists the earlier job only 45 s late.
        const r = await acquire({ list: async () => { seen.push(t); return t < 45_000 ? [me] : t < 5 * 60_000 ? [late, me] : [me]; }, meRun: 2, sleep: async ms => { t += ms; }, now: () => t, log: () => {} });
        expect(r.ok).toBe(true);
        expect(seen[1]).toBe(60_000);
        expect(t).toBeGreaterThanOrEqual(5 * 60_000);
    });
});

describe("docs: path A says a release never holds back an autofix, with real timings", () => {
    const doc = readFileSync(join(ROOT, "docs", "RELEASING.md"), "utf8");
    const a = doc.slice(doc.indexOf("### A. The app does not change"), doc.indexOf("### B. The app changes"));
    it("names the two jobs, the lock only for the publish, the stop after an autofix, and 14 to 16 minutes", () => {
        for (const t of ["A release never holds back an autofix", "holds no lock", "Bump the version".toLowerCase(), "14 to 16 minutes", "A dry run never takes the lock"]) expect(a.toLowerCase(), t).toContain(t.toLowerCase());
        expect(a).not.toContain("2 to 3 hours");
    });
});

describe("R5 R6 R7 inputs and the app set", () => {
    it("R6 a malformed version input stops before anything reaches GITHUB_OUTPUT", () => {
        for (const bad of ["1.2", "0.2.17x", "0.2.17 kind=go", "v0.2.17"]) {
            const d = mkdtempSync(join(tmpdir(), "subline-pre-"));
            const r = runStep(step("pre").run, d, { REF: "abcdef1", WANT_VERSION: bad });
            expect(r.status, bad).not.toBe(0);
            expect(r.outputs.why, bad).toBe("Not a version: give X.Y.Z (or nothing).");
            expect(Object.keys(r.outputs), bad).toEqual(["why"]);
        }
    });
    it("R7 the release script that drives the signed build is an app input", () => {
        expect(isAppInput("installer/scripts/release.mjs")).toBe(true);
        expect(isAppInput("installer/scripts/buildMod.mjs")).toBe(false);
    });
    it("R5 a ref off main never gets its own script run", () => {
        const d = mkdtempSync(join(tmpdir(), "subline-offmain-"));
        const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: d, encoding: "utf8" });
        mkdirSync(join(d, "scripts"));
        cpSync(join(ROOT, "scripts", "stampBuild.mjs"), join(d, "scripts", "stampBuild.mjs"));
        writeFileSync(join(d, "package.json"), JSON.stringify({ name: "x", version: "0.2.17" }));
        git("init", "-q", "-b", "main"); git("add", "-A"); git("commit", "-qm", "c1"); git("update-ref", "refs/remotes/origin/main", "HEAD");
        git("checkout", "-qb", "side");
        const marker = join(d, "ran");
        writeFileSync(join(d, "scripts", "stampBuild.mjs"), `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(marker)}, "1"); export const computeStamp = () => ({ version: "9.9.9", buildId: "0".repeat(16) }); export const renderStamp = () => "";`);
        git("commit", "-qam", "side");
        const feed = join(d, "feed.json"); writeFileSync(feed, JSON.stringify(FEED));
        const r = spawnSync("node", [SCRIPT, "preflight", "--repo", d, "--rel", d, "--ref", "HEAD", "--feed", feed, "--latest", "v0.2.16"], { encoding: "utf8" });
        expect(r.stdout).toContain("the ref is not a commit on main");
        expect(existsSync(marker)).toBe(false);
    });
});

describe("R9 RELEASING.md path A is complete", () => {
    const doc = readFileSync(join(ROOT, "docs", "RELEASING.md"), "utf8");
    const a = doc.slice(doc.indexOf("### A. The app does not change"), doc.indexOf("### B. The app changes"));
    it("names every version bump, the desktop first-start check, and no stale pointer", () => {
        for (const t of ["`package.json`", "`installer/package.json`", "`ADDON_VERSION` in `installer/scripts/webManifest.mjs`", "desktop first-start check", "releaseGateFirstStart.mjs"]) expect(a, t).toContain(t);
        expect(doc).not.toContain("as in the short version above");
        expect(doc).not.toMatch(/Nothing uploads a zip to a store/);
    });
});
