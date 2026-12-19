/**
 * The patch-fix workflows (ci/public/workflows/patch-fix.yml and
 * patch-fix-publish.yml) and their helper (scripts/patchFix.mjs). Held to the
 * owner's rules: Canary alone never makes a live fix (main only), nothing public before the
 * Publish press, secrets only where needed, the gates from main's checkout.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { execFileSync, spawnSync } from "node:child_process";

import { brief, earlyScope, eventPayload, failingRows, hotfixNotes, hotfixVersion, needVerdict, reuseLiterals, reuseUpstream, SURFACES_FILE, surfaceName, surfaceNames, targetsFrom } from "../../scripts/patchFix.mjs";
import { blankLiterals, parseErrors, upstreamArray } from "../../scripts/patchFixGate.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const req = createRequire(import.meta.url);
const yaml = createRequire(req.resolve("electron-builder"))("js-yaml") as { load: (s: string) => any; };
const load = (name: string) => { const source = readFileSync(join(ROOT, "ci", "public", "workflows", name), "utf8"); return { source, wf: yaml.load(source) }; };
const relayFixes = readFileSync(join(ROOT, "relay", "src", "fixes.ts"), "utf8");

function checkDir(states: Record<string, Record<string, "pass" | "fail" | "error">>) {
    const dir = mkdtempSync(join(tmpdir(), "subline-fix-targets-"));
    for (const [branch, chans] of Object.entries(states)) {
        mkdirSync(join(dir, branch));
        for (const [ch, st] of Object.entries(chans)) {
            writeFileSync(join(dir, branch, `${ch}.code`), st === "pass" ? "0\n" : st === "fail" ? "1\n" : "2\n");
            if (st !== "error") writeFileSync(join(dir, branch, `${ch}.json`), JSON.stringify({ build: 1, rows: [] }));
        }
    }
    return dir;
}

describe("targets: which code needs a fix after a patch check", () => {
    it("Stable or PTB failing on live or main starts a fix there, live first", () => {
        expect(targetsFrom(checkDir({ main: { stable: "pass", ptb: "fail", canary: "fail" }, live: { stable: "fail", ptb: "pass", canary: "pass" } }), ["stable", "ptb", "canary"])).toEqual(["live", "main"]);
    });
    it("a failure only on Canary: a live fix (early, owner goal 2026-12-11), never main (main-canary does that)", () => {
        expect(targetsFrom(checkDir({ main: { stable: "pass", ptb: "pass", canary: "fail" }, live: { stable: "pass", ptb: "pass", canary: "fail" } }), ["stable", "ptb", "canary"])).toEqual(["live"]);
        expect(targetsFrom(checkDir({ main: { stable: "pass", ptb: "pass", canary: "fail" } }), ["stable", "ptb", "canary"])).toEqual([]);
    });
    it("a check that could not run starts nothing", () => {
        expect(targetsFrom(checkDir({ live: { stable: "error", ptb: "error", canary: "error" } }), ["stable", "ptb", "canary"])).toEqual([]);
    });
    it("a channel not checked this run counts for nothing", () => {
        expect(targetsFrom(checkDir({ live: { canary: "fail" } }), ["ptb"])).toEqual([]);
        // The relay's Canary-only dispatch: live failing on Canary starts the early live fix.
        expect(targetsFrom(checkDir({ live: { canary: "fail" } }), ["canary"])).toEqual(["live"]);
    });
    it("--any-channel (the compat candidate's trigger) counts a Canary failure, never a check that could not run", () => {
        const dir = checkDir({ main: { stable: "pass", ptb: "pass", canary: "pass" }, live: { stable: "pass", ptb: "pass", canary: "fail" } });
        expect(targetsFrom(dir, ["stable", "ptb", "canary"], { anyChannel: true })).toEqual(["live"]);
        expect(targetsFrom(checkDir({ live: { stable: "error", ptb: "error", canary: "error" } }), ["stable", "ptb", "canary"], { anyChannel: true })).toEqual([]);
    });
});

describe("need, brief, version, notes, event", () => {
    const dir = mkdtempSync(join(tmpdir(), "subline-fix-need-"));
    const row = (plugin: string) => ({ plugin, find: "x", ok: false, active: true, why: "match had no effect", features: ["thread-title"] });
    writeFileSync(join(dir, "stable.json"), JSON.stringify({ build: 660103, rows: [{ ...row("A"), ok: true }] }));
    writeFileSync(join(dir, "ptb.json"), JSON.stringify({ build: 661871, rows: [row("VcTranslate"), { ...row("Off"), active: false }] }));
    writeFileSync(join(dir, "canary.json"), JSON.stringify({ build: 661900, rows: [row("VcTranslate")] }));

    it("reads only active failing rows, with the build of each channel", () => {
        const f = failingRows(dir);
        expect(f.rows.map(r => `${r.channel}:${r.plugin}`)).toEqual(["ptb:VcTranslate", "canary:VcTranslate"]);
        expect(f.builds).toEqual({ stable: 660103, ptb: 661871, canary: 661900 });
        expect(needVerdict(f.rows)).toBe(0);
        expect(needVerdict(f.rows.filter(r => r.channel === "canary"))).toBe(3);
        expect(needVerdict([])).toBe(4);
    });
    it("the brief states where a fix may go, what decides (behaviour, not shape) and how to check", () => {
        const b = brief(failingRows(dir).rows, { bundleDir: "/b", trusted: "/t" });
        expect(b).toContain("PTB 661871: plugin VcTranslate");
        expect(b).toContain("## Where a fix may go");
        expect(b).toContain("installer/scripts/vencordRewrites.mjs, UPSTREAM_PATCH_FIXES");
        expect(b).toContain("never add or drop a patch or a plugin");
        expect(b).toContain("byte for byte the code the old patches made, except in the modules a patch");
        expect(b).toContain("Subline translates a test message");
        expect(b).toContain("The unit tests that passed before your fix still pass");
        expect(b).toContain("node --max-old-space-size=4096 /t/scripts/checkPatches.mjs --vencord installer/build/vencord --channel stable --bundle-dir /b/stable");
        expect(b).toContain("node scripts/stampBuild.mjs");
        expect(b).not.toContain("## Attempt");
    });
    it("a retry's brief carries the exact refusal of the last try", () => {
        const b = brief(failingRows(dir).rows, { bundleDir: "/b", trusted: "/t", feedback: "### Refused by: canary code unchanged outside the fixed patches", attempt: 2 });
        expect(b).toContain("## Attempt 2: the last attempt was refused");
        expect(b).toContain("### Refused by: canary code unchanged outside the fixed patches");
    });
    it("the hotfix version is one patch up, never a minor jump, skipping taken tags", () => {
        expect(hotfixVersion("0.2.9", "0.2.9")).toBe("0.2.10");
        expect(hotfixVersion("0.2.9", "0.2.10")).toBe("0.2.11");
        expect(hotfixVersion("0.2.9", "0.2.8", ["v0.2.10", "v0.2.11"])).toBe("0.2.12");
        expect(hotfixVersion("0.2.99", "bad")).toBe("0.2.100");
        expect(() => hotfixVersion("x", "0.2.9")).toThrow();
    });
    it("the notes promise nothing beyond the fix", () => {
        const n = hotfixNotes("0.2.10", { changes: [{ features: ["thread-title", "stage-topic"] }] });
        expect(n).toContain("# Subline 0.2.10");
        expect(n).toContain("Fixed: thread title, stage topic.");
    });
    it("the relay event carries every change, the gates and the builds, in the shape fixes.ts validates", () => {
        const e = eventPayload({
            kind: "candidate", id: "live-0.2.10-1", target: "live", runUrl: "https://github.com/surfer05/subline-dev/actions/runs/1",
            version: "0.2.10", baseVersion: "0.2.9", branch: "autofix/live-ptb-661871", commit: "a".repeat(40),
            diff: { ok: true, problems: [] },
            bundle: { ok: true, problems: [], scope: { ok: true, problems: [] }, built: { ok: true, refused: [] },
                channels: {
                    stable: { build: 660103, ok: true, failed: [], code: { ok: true, refused: [] }, parse: { ok: true, unparsable: [] } },
                    ptb: { build: 661871, ok: true, failed: [], code: { ok: false, refused: [{ id: "4711" }] }, parse: { ok: true, unparsable: [] } }
                },
                changes: [{ plugin: "VcTranslate", index: 2, find: null, matches: [{ j: 1, old: "/a/", new: "/(?:a|b)/" }], other: true, stable: "identical", features: [] }] },
            failing: failingRows(dir),
            extraGates: [{ name: "Canary 661900 Discord starts and translates", ok: true, detail: "" }]
        });
        expect(e.changes).toEqual([
            { plugin: "VcTranslate", what: "match 2 of patch 3", old: "/a/", new: "/(?:a|b)/", stable: "identical", features: [] },
            { plugin: "VcTranslate", what: "patch 3 (more than its find/match)", old: "", new: "changed", stable: "identical", features: [] }
        ]);
        expect(e.gates.map(g => [g.name, g.ok])).toEqual([
            ["Changed files are patch definitions", true], ["Restores existing features only", true], ["Built mod differs only in patch files", true],
            ["Patched code still parses", true], ["Stable 660103 patch check", true], ["Stable 660103 code unchanged outside the fixed patches", true],
            ["PTB 661871 patch check", true], ["PTB 661871 code unchanged outside the fixed patches", false], ["Canary 661900 Discord starts and translates", true]
        ]);
        expect(e.gates.find(g => g.name.startsWith("PTB 661871 code"))!.detail).toBe("modules 4711 differ");
        // The relay's own names for these gates (it publishes by itself only with all of them passing).
        for (const end of [" patch check", " code unchanged outside the fixed patches", " Discord starts and translates"]) expect(relayFixes).toContain(`"${end}"`);
        expect(relayFixes).toContain('SCOPE_GATE = "Restores existing features only"');
        expect(e.builds).toEqual({ stable: 660103, ptb: 661871, canary: 661900 });
        // A Subline patch gets the plain name of its place when the names are known (the owner page and the mail show it).
        const named = eventPayload({
            kind: "candidate", id: "live-0.2.10-1", target: "live", runUrl: "https://github.com/surfer05/subline-dev/actions/runs/1",
            bundle: { ok: true, problems: [], channels: {}, changes: [
                { plugin: "VcTranslate", index: 1, find: { old: "\"a:\"", new: "\"b:\"" }, matches: [], stable: "identical", features: [] },
                { plugin: "OtherPlugin", index: 1, find: { old: "\"c\"", new: "\"d\"" }, matches: [], stable: "identical", features: [] }] },
            names: ["Channel topic", "Scheduled event description"]
        });
        expect(named.changes.map(c => c.name)).toEqual(["Scheduled event description", undefined]);
        // The relay's validator reads exactly these keys.
        for (const k of ["kind", "id", "target", "runUrl", "version", "baseVersion", "branch", "commit", "failing", "changes", "gates", "builds", "reason"]) expect(relayFixes).toContain(`v.${k}`);
    });
});

describe("patch place names", () => {
    it("are short and plain, from each patch's surface text", () => {
        expect(surfaceName("forum post card title (in place)")).toBe("Forum post card title");
        expect(surfaceName("custom status in the profile header: the translation IN PLACE of the status text, with a toggle at its end")).toBe("Custom status in the profile header");
        expect(surfaceName("names: @mentions in messages (and in reply previews): hover")).toBe("Names: @mentions in messages");
    });
    it("cover every patch Subline ships, in its order", () => {
        const src = readFileSync(join(ROOT, SURFACES_FILE), "utf8");
        const names = surfaceNames(src);
        // index.tsx ships SURFACE_PATCHES in order: one name per find.
        expect(names.length).toBe((src.match(/^ {8}find: /gm) ?? []).length);
        expect(names[3]).toBe("Forum post card title");
        expect(names.every(n => n.length > 3 && n.length <= 80)).toBe(true);
    });
});

describe("patch-fix.yml", () => {
    const { source, wf } = load("patch-fix.yml");
    const on = wf.on ?? wf[true as any];
    const all = (job: string) => wf.jobs[job].steps as Array<Record<string, any>>;

    it("runs only when started (by the patch check or by hand), for live or main", () => {
        expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
        expect(on.workflow_dispatch.inputs.target.options).toEqual(["live", "main", "drill", "probe"]);
        expect(on.workflow_dispatch.inputs.canary).toEqual(expect.objectContaining({ type: "boolean", default: false }));
        // The title carries the kind (budget per kind), the failing builds (budget per build) and the try.
        expect(wf["run-name"]).toBe("Patch fix (${{ inputs.target }}${{ inputs.canary && ', canary' || '' }}${{ inputs.target == 'drill' && format(', {0}', inputs.drill) || '' }})${{ inputs.builds != '' && format(' [{0}]', inputs.builds) || '' }}${{ inputs.attempt != '' && inputs.attempt != '1' && format(' try {0}', inputs.attempt) || '' }}");
        expect(Object.keys(on.workflow_dispatch.inputs)).toEqual(["target", "canary", "early", "drill", "builds", "attempt", "feedback_run", "budget_since"]);
        expect(on.workflow_dispatch.inputs.drill.options).toEqual(["find", "vencord", "helper", "multi"]);
        expect(wf.concurrency).toEqual({ group: "patch-fix-${{ inputs.target }}${{ inputs.target == 'drill' && format('-{0}', inputs.drill) || '' }}", "cancel-in-progress": false });
    });
    it("the budget: tries per Discord build (runs of 7 days, runs that were no try left out), not a UTC day", () => {
        expect(wf.env.MAX_RUNS).toBeUndefined();
        const run = all("fix").find(s => s.id === "budget")!.run as string;
        expect(run).toContain("since=$(date -u -d '7 days ago' +%F)");
        expect(run).toContain('select(.name == \\"$NOT_A_TRY_STEP\\" and .conclusion == \\"success\\")');
        expect(run).toContain('patchFix.mjs" budget --kind "$kind" --tokens "$TOKENS"');
        expect(run).toContain('[ "$TARGET" = drill ] && { kind="Patch fix (drill, $DRILL)"; window=(--window-hours 12); }');
        expect(wf.env.NOT_A_TRY_STEP).toBe("Not a try (Claude login refused, or a pipeline defect)");
        for (const job of ["fix", "gate"]) expect(all(job).filter(s => s.name === wf.env.NOT_A_TRY_STEP).map(s => s.if)).toEqual(["always() && steps.decide.outputs.outcome == 'pipeline'"]);
    });
    it("the refusal loop: a refused try sends its exact refusal to the next try; the last one goes to a person; a pipeline defect is no try", () => {
        for (const job of ["fix", "gate"]) {
            const next = all(job).find(s => s.name === "Start the next try")!;
            expect(next.if).toBe("always() && steps.decide.outputs.outcome == 'retry'");
            expect(next.run).toContain('-f attempt="$((');
            expect(next.run).toContain('-f feedback_run="$GITHUB_RUN_ID"');
            expect(next.run).toContain('-f builds="$TOKENS"');
            const up = all(job).find(s => s.name === "Upload the refusal")!;
            expect(up.with.name).toBe("refusal-${{ github.run_id }}");
        }
        const decide = all("gate").find(s => s.id === "decide")!.run as string;
        expect(decide).toContain('elif [ "$KIND" = fix ] && [ "${LEFT:-0}" -gt 0 ]; then echo "outcome=retry"');
        expect(decide).toContain('node scripts/patchFix.mjs refusal "${args[@]}"');
        // The next try reads it into the brief.
        expect(all("fix").find(s => s.name === "The last try's refusal")!.run).toContain('gh run download "$FEEDBACK_RUN" -n "refusal-$FEEDBACK_RUN"');
        expect(all("fix").find(s => s.id === "need")!.run).toContain('--feedback "$RUNNER_TEMP/feedback/refusal.md" --attempt "$ATTEMPT"');
        // A pipeline defect tells the relay on the pipeline track (no mail); a real refusal after the last try, the patch track (one mail).
        const told = all("gate").find(s => s.name === "Tell the relay")!.run as string;
        expect(told).toContain('event --kind human --track pipeline --id "$id"');
        expect(told).toContain('--id "refused-$TARGET-$hash"');
        expect(all("fix").find(s => s.name === "Tell the relay (needs a person, or a pipeline defect)")!.run).toContain("extra=(--track pipeline)");
    });
    it("the agent: the owner's Claude plan, Sonnet, capped turns, only reading, editing and the build/check commands", () => {
        const agent = all("fix").find(s => String(s.uses ?? "").startsWith("anthropics/claude-code-action@"))!;
        expect(agent.uses).toMatch(/@[0-9a-f]{40}$/);
        expect(agent.with.claude_code_oauth_token).toBe("${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}");
        expect(agent.with.anthropic_api_key).toBeUndefined();
        expect(agent.with.claude_args).toContain("--model sonnet");
        expect(agent.with.claude_args).toMatch(/--max-turns \d+/);
        expect(agent.with.claude_args).not.toMatch(/Bash\((git|gh|curl|npm|npx)/);
        expect(agent.with.claude_args).not.toMatch(/Bash\(\*|Bash"|Write/);
        expect(wf.jobs.fix["timeout-minutes"]).toBeLessThanOrEqual(120);
    });
    it("the gates run from a fresh checkout of main, the diff gate before anything of the fix is built", () => {
        const g = all("gate");
        expect(g[0]!.uses).toMatch(/^actions\/checkout@/);
        expect(g[0]!.with?.ref).toBeUndefined();
        const names = g.map(s => s.name);
        expect(names.indexOf("Gate 1, the files (before anything of the fix runs)")).toBeLessThan(names.indexOf("Build the old code and the fixed code"));
        expect(g.find(s => s.name?.startsWith("Gate 2"))!.run).toContain("scripts/patchFixGate.mjs bundle");
        expect(g.find(s => s.name?.startsWith("Gate 3"))!.run).toContain("node scripts/testGate.mjs --old");
        // Gate 4: real Discord, all three channels, starting and translating, before any draft or merge.
        const boot = g.find(s => s.id === "boot")!;
        expect(boot.run).toContain("for ch in stable ptb canary; do");
        expect(boot.run).toContain("--translate");
        expect(boot.run).toContain("node scripts/patchFix.mjs boot --dir gate/boot");
        expect(names.indexOf(boot.name)).toBeLessThan(names.indexOf("live (or drill): the draft release (nothing public)"));
        expect(names.indexOf(boot.name)).toBeLessThan(names.indexOf("main: the fix goes onto main (restamped)"));
    });
    it("makes nothing public: a draft release in the private dev repo only", () => {
        expect(source).not.toMatch(/subline-page\/(subline|vctranslate)(?!-ci\b|\/releases\/latest\/download\/subline-release\.json)/);
        expect(source).not.toContain("PUBLISH_TOKEN");
        const candidate = all("gate").find(s => s.id === "candidate")!;
        expect(candidate.run).toContain('gh release create "fix-$id" --draft');
        // The run is in the public CI repo; the draft (and every push) goes to the dev repo.
        expect(wf.env.DEV_REPO).toBe("surfer05/subline-dev");
        expect(candidate.env.GH_REPO).toBe("${{ env.DEV_REPO }}");
        expect(source).not.toMatch(/https:\/\/github\.com\/\$GH_REPO\.git/);
    });
    it("secrets reach only the steps that need them, and never a command line", () => {
        const secrets = [...source.matchAll(/secrets\.([A-Z_]+)/g)].map(m => m[1]);
        expect(new Set(secrets)).toEqual(new Set(["CLAUDE_CODE_OAUTH_TOKEN", "WATCH_REPORT_SECRET", "DEV_PUSH_TOKEN", "SUBLINE_CI_INSTALL", "SUBLINE_CI_CODE"]));
        // The CI relay credential (bootCheck.mjs THE REAL RELAY) reaches the boot gate only, as env, never the Claude step.
        for (const name of ["SUBLINE_CI_INSTALL", "SUBLINE_CI_CODE"]) {
            const holders = ["probe", "fix", "gate"].flatMap(job => all(job)).filter(st => JSON.stringify(st).includes(`secrets.${name}`));
            expect(holders.map(st => st.id)).toEqual(["boot"]);
            expect(holders[0]!.env[name]).toBe(`\${{ secrets.${name} }}`);
        }
        // The dev-repo token reaches only the checkouts and the steps that push or
        // read drafts there, as env (or the checkout's token), never on a command
        // line, and never the Claude step.
        const pushers = ["fix", "gate"].flatMap(job => all(job)).filter(st => JSON.stringify(st).includes("DEV_PUSH_TOKEN"));
        expect(pushers.map(st => st.name)).toEqual(["Check out", "The code to fix", "Is a fix due (any channel for live), and not waiting already", "Push the fix branch",
            "Check out main (the gates come from here, never from the fix)", "Build the candidate (live: version bump, mod, feed file, add-on zip; main: the add-on)",
            "live (or drill): the draft release (nothing public)", "main: the fix goes onto main (restamped)"]);
        for (const st of pushers) {
            if (st.uses) { expect(st.with.token).toBe("${{ secrets.DEV_PUSH_TOKEN }}"); expect(st.with["persist-credentials"]).toBe(false); }
            else expect(st.env.PUSH_TOKEN ?? st.env.GH_TOKEN).toBe("${{ secrets.DEV_PUSH_TOKEN }}");
        }
        expect(JSON.stringify(all("fix").find(s => s.id === "agent"))).not.toContain("DEV_PUSH_TOKEN");
        for (const job of ["fix", "gate"]) for (const s of all(job)) {
            if (String(s.run ?? "").includes("WATCH_REPORT_SECRET")) expect(s.run).toContain("printf 'authorization: Bearer %s\\n' \"$WATCH_REPORT_SECRET\" | curl");
            expect(String(s.run ?? "")).not.toMatch(/\$\{\{\s*(inputs|github\.event|secrets)/);
        }
    });
    it("pins every action", () => {
        for (const job of ["probe", "fix", "gate"]) for (const s of all(job).filter(x => x.uses)) expect(String(s.uses)).toMatch(/@[0-9a-f]{40}$/);
    });
    it("a fix not made or refused is a result: the run stays green, later steps skip, the relay step alone may fail", () => {
        const byId = (job: string, id: string) => all(job).find(s => s.id === id)!;
        for (const [job, ids] of [["fix", ["base", "before", "need", "reuse", "agent", "push"]], ["gate", ["diff", "build", "bundle", "tests", "candidate", "merged"]]] as const) {
            for (const id of ids) expect(byId(job, id)["continue-on-error"], `${job} ${id}`).toBe(true);
            for (const id of ids.slice(1)) expect(String(byId(job, id).if), `${job} ${id}`).toContain("!contains(steps.*.outcome, 'failure')");
        }
        // Nothing of a failed agent run is pushed.
        expect(String(byId("fix", "push").if)).toContain("!contains(steps.*.outcome, 'failure')");
        const needs = all("fix").find(s => s.name === "Tell the relay (needs a person, or a pipeline defect)")!;
        expect(needs.if).toContain("steps.decide.outputs.outcome == 'human' || steps.decide.outputs.outcome == 'pipeline'");
        const told = all("gate").find(s => s.name === "Tell the relay")!;
        expect(all("gate").find(s => s.id === "decide")!.env.OK).toBe("${{ job.status == 'success' && !contains(steps.*.outcome, 'failure') }}");
        for (const s of [needs, told]) {
            expect(s["continue-on-error"]).toBeUndefined();
            expect(s.run).toContain('[ -n "$WATCH_REPORT_SECRET" ] || { echo "::error::WATCH_REPORT_SECRET is not set: the relay was not told."; exit 1; }');
        }
    });
});

describe("patch-fix-publish.yml", () => {
    const { source, wf } = load("patch-fix-publish.yml");
    const on = wf.on ?? wf[true as any];
    const steps = wf.jobs.publish.steps as Array<Record<string, any>>;
    const named = (n: string) => steps.find(s => s.name === n)!;

    it("takes the candidate id the relay dispatches, and nothing runs it on a schedule", () => {
        expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
        expect(Object.keys(on.workflow_dispatch.inputs)).toEqual(["candidate"]);
        expect(relayFixes).toContain('inputs: { candidate: id }');
        expect(relayFixes).toContain('PUBLISH_WORKFLOW = "patch-fix-publish.yml"');
    });
    it("checks again before anything public: still the live version, gates on Discord's code of now", () => {
        const order = steps.map(s => s.name);
        expect(order.indexOf("Still for the version users run?")).toBeLessThan(order.indexOf("Publish"));
        expect(order.indexOf("Gates again, on Discord's code of now")).toBeLessThan(order.indexOf("Publish"));
        expect(named("Gates again, on Discord's code of now").run).toContain("scripts/patchFixGate.mjs bundle");
        expect(named("Gates again, on Discord's code of now").run).toContain("scripts/patchFixGate.mjs diff");
    });
    it("one run at a time, never dropped: no concurrency group (GitHub cancels an older pending run); the publish lock first", () => {
        expect(wf.concurrency).toBeUndefined();
        const lock = steps.findIndex(s => s.id === "lock");
        expect(lock).toBeGreaterThan(-1);
        expect(lock).toBeLessThan(steps.findIndex(s => s.id === "draft"));
        expect(steps[lock]!.run).toContain("node scripts/publishLock.mjs");
        expect(steps[lock]!.run).toContain("set -o pipefail");
        // A drill never takes the lock (it never delays a real autofix).
        expect(steps.find(s => s.id === "draft")!.if).toBe("steps.lock.outcome == 'success' || (env.DRILL == 'true' && steps.lock.outcome == 'skipped')");
        // A lock that gave up reaches the relay as publish-failed with its reason.
        expect(named("Tell the relay").env.FAILED).toContain("steps.lock.outputs.why");
    });
    it("a publish-hotfix STOP (stderr) is caught: pipefail, and stderr into the log", () => {
        const r = named("Publish").run as string;
        expect(r).toContain("set -o pipefail");
        expect(r.match(/publish-hotfix\.sh 2>&1 \| tee publish\.log \|\|/g)).toHaveLength(2);
    });
    it("the publish token goes to the publish step only", () => {
        for (const s of steps) {
            const has = JSON.stringify(s).includes("PUBLISH_TOKEN");
            expect(has).toBe(s.name === "Publish");
        }
        expect(named("Publish").run).toContain("bash scripts/publish-hotfix.sh");
    });
    it("tells the relay published, stale or publish-failed, always", () => {
        const r = named("Tell the relay");
        expect(r.if).toBe("always()");
        expect(r.run).toContain("kind=published");
        expect(r.run).toContain("kind=stale");
        expect(r.run).toContain("kind=publish-failed");
        expect(source).not.toMatch(/run: .*\$\{\{\s*(inputs|secrets)/);
    });
});

describe("the drill (patch-fix.yml target drill; patch-fix-publish.yml drill-* ids)", () => {
    const fix = load("patch-fix.yml"), pub = load("patch-fix-publish.yml");
    const steps = (w: { wf: any }, job: string) => w.wf.jobs[job].steps as any[];

    it("breaks the live code the drill's way (patchFix.mjs drillBreak) on a branch of its own, and its ids say drill", () => {
        const base = steps(fix, "fix").find(s => s.name === "The code to fix")!;
        expect(base.run).toContain('patchFix.mjs" drill --kind "$DRILL" --repo .');
        expect(base.run).toContain("refs/heads/drill/base-$DRILL");
        expect(pub.wf.jobs.publish.steps.find((x: any) => x.name === "Tidy up and check again").run).toContain('for b in "$BRANCH" "drill/base-$kind"; do');
        expect(steps(fix, "gate").find(s => s.id === "candidate")!.run).toContain("echo drill || echo live");
        // The relay only knows live and main: a drill is told as live, with drill ids.
        expect(fix.source).not.toMatch(/--target "\$TARGET"/);
        expect(fix.source.match(/\$\{TARGET\/drill\/live\}/g)!.length).toBe(2);
    });

    it("a drill publishes nothing: the publish script runs dry, no store upload, main untouched, no patch check", () => {
        const s = steps(pub, "publish");
        expect(pub.wf.jobs.publish.env.DRILL).toBe("${{ startsWith(inputs.candidate, 'drill-') }}");
        expect(s.find(x => x.id === "publish")!.run).toContain("DRY_RUN=1 bash scripts/publish-hotfix.sh");
        expect(s.find(x => x.id === "cws")!.if).toContain("env.DRILL != 'true'");
        expect(s.find(x => x.name?.startsWith("main's version follows"))!.if).toContain("env.DRILL != 'true'");
        const tidy = s.find(x => x.name === "Tidy up and check again")!.run as string;
        expect(tidy.indexOf("exit 0")).toBeLessThan(tidy.indexOf("gh workflow run patch-check.yml"));
    });
});

describe("patch-fix.yml gate 3 counts only NEW test failures (drill run 43207945079; 0.2.15's pinned test, 2026-12-17)", () => {
    const { wf } = load("patch-fix.yml");
    it("runs the tests on the code before and after the fix (testGate.mjs), main's rewrites of a test excused for live", () => {
        const run = (wf.jobs.gate.steps as any[]).find(s => s.id === "tests")!.run as string;
        expect(run).toContain('for d in "$RUNNER_TEMP/new" "$RUNNER_TEMP/old"; do');
        expect(run).toContain('node scripts/testGate.mjs --old "$RUNNER_TEMP/old" --new "$RUNNER_TEMP/new"');
        expect(run).toContain('main=(--main "$GITHUB_WORKSPACE" --base-ref "$BASE")');
        expect(run).toContain('if [ "$code" = 1 ]; then echo "kind=fix"');
    });
});

/* ============================================ Canary fixes (2026-11-24) == */

describe("a NEW Canary-only failure starts a fix for main only", () => {
    const all3 = ["stable", "ptb", "canary"];
    it("main failing on Canary alone, new to the issue: main-canary", () => {
        const dir = checkDir({ main: { stable: "pass", ptb: "pass", canary: "fail" }, live: { stable: "pass", ptb: "pass", canary: "fail" } });
        // live failing on Canary too: the early live fix as well (2026-12-11).
        expect(targetsFrom(dir, all3, { canaryNew: ["live/canary", "main/canary"] })).toEqual(["live", "main-canary"]);
    });
    it("a Canary failure the issue already held starts nothing", () => {
        const dir = checkDir({ main: { stable: "pass", ptb: "pass", canary: "fail" } });
        expect(targetsFrom(dir, all3, { canaryNew: [] })).toEqual([]);
        expect(targetsFrom(dir, all3, { canaryNew: ["live/canary"] })).toEqual([]);
        // Without the list (the old call) nothing changes.
        expect(targetsFrom(dir, all3)).toEqual([]);
    });
    it("main already fixed for Stable or PTB: no second run for Canary", () => {
        const dir = checkDir({ main: { stable: "pass", ptb: "fail", canary: "fail" } });
        expect(targetsFrom(dir, all3, { canaryNew: ["main/canary", "main/ptb"] })).toEqual(["main"]);
    });
    it("a Canary check that could not run starts nothing; only live failing on Canary starts live alone (early)", () => {
        expect(targetsFrom(checkDir({ main: { stable: "pass", ptb: "pass", canary: "error" } }), all3, { canaryNew: ["main/canary"] })).toEqual([]);
        expect(targetsFrom(checkDir({ main: { stable: "pass", ptb: "pass", canary: "pass" }, live: { canary: "fail" } }), all3, { canaryNew: ["live/canary"] })).toEqual(["live"]);
    });
    it("a run that checked Canary alone (the relay's Canary dispatch) still starts it", () => {
        expect(targetsFrom(checkDir({ main: { canary: "fail" } }), ["canary"], { canaryNew: ["main/canary"] })).toEqual(["main-canary"]);
    });
    it("need --canary: a Canary-only failure is a fix due; nothing failing is still nothing", () => {
        const rows = [{ channel: "canary", build: 679961, plugin: "VcTranslate", find: "x", why: "", features: [] }];
        expect(needVerdict(rows)).toBe(3);
        expect(needVerdict(rows, { canary: true })).toBe(0);
        expect(needVerdict([], { canary: true })).toBe(4);
    });
    it("the event of a Canary run says scope canary; others carry no scope", () => {
        const base = { kind: "merged", id: "main-1", target: "main", runUrl: "https://github.com/surfer05/subline-dev/actions/runs/1" };
        expect(eventPayload({ ...base, scope: "canary" }).scope).toBe("canary");
        expect(eventPayload(base).scope).toBeUndefined();
        expect(eventPayload({ ...base, scope: "other" }).scope).toBeUndefined();
        expect(relayFixes).toContain("v.scope");
    });
});

describe("patch-fix.yml: the Canary run, the reuse from main, the probe", () => {
    const { source, wf } = load("patch-fix.yml");
    const fix = wf.jobs.fix.steps as Array<Record<string, any>>;
    const byId = (id: string) => fix.find(s => s.id === id)!;

    it("a Canary run fixes main only, and has its own budget (its own title)", () => {
        expect(byId("trusted").run).toContain('if [ "$CANARY" = true ] && [ "$TARGET" != main ]; then');
        expect(wf.jobs.fix.env.CANARY).toBe("${{ inputs.canary }}");
        expect(wf.jobs.gate.env.CANARY).toBe("${{ inputs.canary }}");
        expect(byId("budget").run).toContain('[ "$CANARY" = true ] && kind="Patch fix ($TARGET, canary)"');
    });
    it("the Canary flag reaches need, the needs-a-person event and the gate's event", () => {
        expect(byId("need").run).toContain('{ [ "$CANARY" = true ] || [ "$TARGET" = live ] || [ "$TARGET" = drill ]; } && canary=(--canary)');
        expect(fix.find(s => s.name === "Tell the relay (needs a person, or a pipeline defect)")!.run).toContain('[ "$CANARY" = true ] && extra=(--scope canary)');
        expect((wf.jobs.gate.steps as any[]).find(s => s.name === "Tell the relay")!.run).toContain('[ "$CANARY" = true ] && scope=(--scope canary)');
        // A Canary run still makes no live draft: the candidate step is live or drill only.
        expect((wf.jobs.gate.steps as any[]).find(s => s.id === "candidate")!.if).toContain("(env.TARGET == 'live' || env.TARGET == 'drill')");
    });
    it("live tries main's fix first; Claude only when that did not pass, and never past the budget", () => {
        const reuse = byId("reuse");
        expect(reuse.if).toContain("env.TARGET == 'live'");
        expect(reuse.if).toContain("env.FEEDBACK_RUN == ''");
        expect(reuse.run).toContain('patchFix.mjs" reuse --repo . --main origin/main --failing "$RUNNER_TEMP/failing.json"');
        expect(reuse.run).toContain("for ch in stable ptb canary; do");
        expect(reuse.run.trim().split("\n").at(-1)).toBe("exit 0");
        expect(reuse.run).toContain("git checkout --quiet -- src/userplugins/vcTranslate installer/scripts/vencordRewrites.mjs");
        const names = fix.map(s => s.id);
        expect(names.indexOf("reuse")).toBeLessThan(names.indexOf("agent"));
        expect(byId("agent").if).toContain("steps.reuse.outputs.reused != 'true'");
        expect(byId("agent").if).toContain("steps.budget.outputs.ok == 'true'");
        expect(byId("push").if).toContain("(steps.reuse.outputs.reused == 'true' || steps.budget.outputs.ok == 'true')");
        expect(byId("agent").with.claude_args).toContain("--max-turns 60");
    });
    it("the probe: the hand run starts a bot run; only the bot run calls Claude, with one turn and no relay", () => {
        const p = wf.jobs.probe;
        expect(p.if).toBe("inputs.target == 'probe'");
        expect(wf.jobs.fix.if).toBe("inputs.target != 'probe'");
        const steps = p.steps as any[];
        expect(steps[0].if).toBe("github.actor != 'github-actions[bot]'");
        expect(steps[0].run).toContain("gh workflow run patch-fix.yml --ref \"$GITHUB_REF_NAME\" -f target=probe");
        const agent = steps.find(s => s.id === "agent")!;
        expect(agent.if).toBe("github.actor == 'github-actions[bot]'");
        expect(agent.with.allowed_bots).toBe("github-actions");
        expect(agent.with.claude_args).toContain("--max-turns 1");
        expect(agent["continue-on-error"]).toBe(true);
        expect(JSON.stringify(p)).not.toContain("WATCH_REPORT_SECRET");
        expect(JSON.stringify(p)).not.toContain("DEV_PUSH_TOKEN");
        expect(JSON.stringify(p)).not.toContain("release");
        expect(p.permissions).toEqual({ contents: "read", actions: "write" });
        // The fix job's Claude step lets the bot in too (the patch check starts it).
        expect(byId("agent").with.allowed_bots).toBe("github-actions");
        expect(source).toContain("PROBE (target probe, by hand)");
    });
});

describe("reuse: the live track takes the fix main already has", () => {
    const ts = req(join(ROOT, "installer", "node_modules", "typescript"));
    const live = [
        "export const P = [",
        "    {",
        "        surface: \"profile bio in the full profile (modal)\",",
        "        find: \"friendsSinceDate:\",",
        "        replacement: [{ match: /(?<=a:)(\\i)/, replace: \"$self.f($1)\" }]",
        "    },",
        "    {",
        "        surface: \"forum title\",",
        "        find: \"postTitleRef:\",",
        "        replacement: [{ match: /b/, replace: \"x\" }]",
        "    }",
        "];",
        ""
    ].join("\n");
    const main = live.replace("find: \"friendsSinceDate:\",", "// PTB moved it.\n        find: \"user_profile_modal_edit\",").replace("/(?<=a:)(\\i)/", "/(?<=(?:a|c):)(\\i)/").replace("/b/", "/b2/");

    it("takes main's find and match for the failing patch only, comments aside", () => {
        const r = reuseLiterals(ts, blankLiterals, live, main, "patches.ts", ["friendsSinceDate:"]);
        expect(r.changes).toEqual([
            { surface: "profile bio in the full profile (modal)", old: "\"friendsSinceDate:\"", new: "\"user_profile_modal_edit\"" },
            { surface: "profile bio in the full profile (modal)", old: "/(?<=a:)(\\i)/", new: "/(?<=(?:a|c):)(\\i)/" }
        ]);
        expect(r.text).toContain("find: \"user_profile_modal_edit\"");
        expect(r.text).toContain("match: /b/,");
        expect(r.text).not.toContain("PTB moved it.");
    });
    it("takes nothing when main's patch differs in more than find/match (a replace changed)", () => {
        const other = main.replace("\"$self.f($1)\"", "\"$self.g($1)\"");
        expect(reuseLiterals(ts, blankLiterals, live, other, "patches.ts", ["friendsSinceDate:"]).changes).toEqual([]);
    });
    it("takes nothing when main has no such patch, or the same texts", () => {
        expect(reuseLiterals(ts, blankLiterals, live, live.replace("profile bio in the full profile (modal)", "gone"), "patches.ts", ["friendsSinceDate:"]).changes).toEqual([]);
        expect(reuseLiterals(ts, blankLiterals, live, live, "patches.ts", ["friendsSinceDate:"]).changes).toEqual([]);
        expect(reuseLiterals(ts, blankLiterals, live, main, "patches.ts", ["notFailing"]).changes).toEqual([]);
    });
    it("what it makes passes the gate's own literal rule against the live text", () => {
        const r = reuseLiterals(ts, blankLiterals, live, main, "patches.ts", ["friendsSinceDate:"]);
        expect(blankLiterals(ts, r.text, "patches.ts").printed).toBe(blankLiterals(ts, live, "patches.ts").printed);
    });
    it("a Vencord patch: main's UPSTREAM_PATCH_FIXES list replaces live's, nothing else", () => {
        const rw = (list: string) => `export const OTHER = 1;\nconst UPSTREAM_PATCH_FIXES = [${list}];\nexport function f() { return UPSTREAM_PATCH_FIXES; }\n`;
        const entry = `{ file: "src/plugins/a/index.ts", what: "x", from: "a", to: "b" }`;
        const r = reuseUpstream(ts, upstreamArray, rw(""), rw(entry));
        expect(r).toEqual({ text: rw(entry), changed: true });
        expect(reuseUpstream(ts, upstreamArray, rw(entry), rw(entry)).changed).toBe(false);
    });
    it("a Vencord patch: the constants main's list names come along (added above the list, or main's text), and the gate passes it", () => {
        const file = (consts: string, list: string) => `export const OTHER = 1;\n${consts}export const UPSTREAM_PATCH_FIXES = [${list}];\nexport function f() { return UPSTREAM_PATCH_FIXES; }\n`;
        const old = `{ file: "src/plugins/a/index.ts", what: "a", from: A_FROM, to: A_TO }`;
        const neu = `{ file: "src/plugins/b/index.ts", what: "b", from: B_FROM, to: B_TO }`;
        const live = file("export const A_FROM = `x`;\nexport const A_TO = `y`;\n", old);
        const main = file("export const A_FROM = `x`;\nexport const A_TO = `y2`;\nexport const B_FROM = [\"p\", \"\"].join(\"\\n\");\nexport const B_TO = `q`;\n", `${neu}, ${old}`);
        const r = reuseUpstream(ts, upstreamArray, live, main);
        expect(r.changed).toBe(true);
        expect(r.text).toContain("export const A_TO = `y2`;");
        expect(r.text).toContain("export const B_FROM = [\"p\", \"\"].join(\"\\n\");");
        expect(r.text.indexOf("export const B_TO")).toBeLessThan(r.text.indexOf("export const UPSTREAM_PATCH_FIXES"));
        expect(parseErrors(ts, r.text, "vencordRewrites.mjs")).toBe(0);
        expect(reuseUpstream(ts, upstreamArray, r.text, main).changed).toBe(false);
    });
    it("the command edits a checkout of the live code from main's commit (git), exit 0; nothing to take, exit 3", () => {
        const repo = mkdtempSync(join(tmpdir(), "subline-reuse-"));
        const g = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
        g("init", "-q", "-b", "main");
        const file = join(repo, "src", "userplugins", "vcTranslate", "surfaces");
        mkdirSync(file, { recursive: true });
        writeFileSync(join(file, "patches.ts"), live);
        g("add", "-A"); g("commit", "-q", "-m", "live");
        const liveSha = g("rev-parse", "HEAD").trim();
        writeFileSync(join(file, "patches.ts"), main);
        g("commit", "-q", "-am", "main fix");
        g("checkout", "-q", "--detach", liveSha);
        const failing = join(repo, "failing.json");
        writeFileSync(failing, JSON.stringify({ rows: [{ channel: "ptb", build: 1, plugin: "VcTranslate", find: "friendsSinceDate:", why: "", features: [] }] }));
        const run = (f: string) => spawnSync("node", [join(ROOT, "scripts", "patchFix.mjs"), "reuse", "--repo", repo, "--main", "main", "--failing", f], { encoding: "utf8" });
        const r = run(failing);
        expect(r.status, r.stderr).toBe(0);
        expect(readFileSync(join(file, "patches.ts"), "utf8")).toContain("find: \"user_profile_modal_edit\"");
        g("checkout", "-q", "--", ".");
        writeFileSync(failing, JSON.stringify({ rows: [{ channel: "ptb", build: 1, plugin: "VcTranslate", find: "somethingElse", why: "", features: [] }] }));
        expect(run(failing).status).toBe(3);
        expect(readFileSync(join(file, "patches.ts"), "utf8")).toBe(live);
    });
});

describe("claude-why: the cause of a failed Claude step, readable without the run log", () => {
    it("names the result's subtype, error flag, turns and text; nothing when it succeeded", async () => {
        const { claudeWhy } = await import("../../scripts/patchFix.mjs");
        expect(claudeWhy([{ type: "system" }, { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "OK" }])).toBe("");
        expect(claudeWhy([{ type: "result", subtype: "success", is_error: true, num_turns: 1, result: "Invalid bearer token\n" }]))
            .toBe("Claude Code: success, is_error, 1 turn(s): Invalid bearer token");
        expect(claudeWhy([{ type: "result", subtype: "error_max_turns", is_error: false, num_turns: 60 }])).toBe("Claude Code: error_max_turns, 60 turn(s)");
        expect(claudeWhy(null)).toBe("Claude Code wrote no execution file (it did not start).");
        expect(claudeWhy([{ type: "assistant" }])).toBe("Claude Code ended without a result.");
    });
    it("the fix job puts it into the needs-a-person reason; the probe into its annotation", () => {
        const { wf } = load("patch-fix.yml");
        const fix = wf.jobs.fix.steps as any[];
        const why = fix.find(s => s.id === "agentwhy")!;
        expect(why.if).toBe("always() && steps.agent.outcome == 'failure'");
        expect(why.env.EXECUTION_FILE).toBe("${{ steps.agent.outputs.execution_file }}");
        expect(fix.find(s => s.id === "decide")!.env.TRY_WHY).toContain("steps.agentwhy.outputs.why");
        expect((wf.jobs.probe.steps as any[]).find(s => s.name === "Note the outcome")!.run).toContain("patchFix.mjs claude-why");
    });
});

describe("features: the relay's names follow a changed find (0.2.15)", async () => {
    const { findChanges, findFeaturesUpdate, FEATURES_FILE, literalText } = await import("../../scripts/patchFix.mjs");
    const { judgeFeatures, fileRule } = await import("../../scripts/patchFixGate.mjs");
    const ts = req(join(ROOT, "installer", "node_modules", "typescript"));
    const features = readFileSync(join(ROOT, FEATURES_FILE), "utf8");
    const patches = readFileSync(join(ROOT, SURFACES_FILE), "utf8");
    const keysOf = (text: string) => {
        const block = text.slice(text.indexOf("export const FIND_FEATURES"), text.indexOf("\n};", text.indexOf("export const FIND_FEATURES")));
        return [...block.matchAll(/^ {4}("(?:[^"\\]|\\.)*"): \[/gm)].map(m => JSON.parse(m[1]!) as string);
    };
    const rawOf = (text: string) => {
        const start = text.indexOf("const RAW_INTL_FINDS");
        const block = text.slice(start, text.indexOf("\n};", start));
        return Object.fromEntries([...block.matchAll(/^ {4}("(?:[^"\\]|\\.)*"): ("(?:[^"\\]|\\.)*"),?$/gm)].map(m => [JSON.parse(m[1]!), JSON.parse(m[2]!)]));
    };

    it("the new find takes the old one's features; the old text stays known for released versions", () => {
        const u = findFeaturesUpdate(features, [{ old: "postTitleRef:", new: "postTitleRef:,forumPost" }]);
        expect(u.followed).toHaveLength(1);
        expect(keysOf(u.text)).toContain("postTitleRef:,forumPost");
        expect(keysOf(u.text)).not.toContain("postTitleRef:");
        expect(keysOf(u.text)).toHaveLength(keysOf(features).length);
        expect(u.text).toContain(`"postTitleRef:,forumPost": ["forum-title"]`);
        expect(rawOf(u.text)["postTitleRef:"]).toBe("postTitleRef:,forumPost");
        // Still TypeScript that parses.
        const sf = ts.createSourceFile("features.ts", u.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        expect(sf.parseDiagnostics.length).toBe(0);
        // Running it twice changes nothing more.
        expect(findFeaturesUpdate(u.text, [{ old: "postTitleRef:", new: "postTitleRef:,forumPost" }]).followed).toEqual([]);
    });

    it("an alias that pointed at the old find points at the new one; quotes inside a find survive", () => {
        const u = findFeaturesUpdate(features, [{ old: "user_profile_modal_edit", new: "user_profile_modal_edit_v2" }, { old: "location:\"CustomStatusVoiceDare\"", new: "location:\"CustomStatusVoiceDare2\"" }]);
        expect(u.followed).toHaveLength(2);
        expect(rawOf(u.text)["friendsSinceDate:"]).toBe("user_profile_modal_edit_v2");
        expect(rawOf(u.text)["user_profile_modal_edit"]).toBe("user_profile_modal_edit_v2");
        expect(keysOf(u.text)).toContain("location:\"CustomStatusVoiceDare2\"");
    });

    it("a find the table does not know is left alone and named", () => {
        const u = findFeaturesUpdate(features, [{ old: "#{intl::SOMETHING}", new: "#{intl::OTHER}" }, { old: "same", new: "same" }]);
        expect(u.text).toBe(features);
        expect(u.unknown).toEqual(["#{intl::SOMETHING}"]);
    });

    it("finds come from the patch file as values, only find texts", () => {
        expect(literalText(ts, "\"a\\\"b\"")).toBe("a\"b");
        expect(literalText(ts, "'x'")).toBe("x");
        expect(literalText(ts, "/re/")).toBeNull();
        const head = patches.replace("find: \"postTitleRef:\",", "find: \"postTitleRef:,forumPost\",");
        expect(head).not.toBe(patches);
        expect(findChanges(ts, patches, head)).toEqual([{ old: "postTitleRef:", new: "postTitleRef:,forumPost" }]);
        // Whatever else the fix changed (behaviour decides), the names follow the finds.
        expect(findChanges(ts, patches, head + "\nexport const x = 1;\n")).toEqual([{ old: "postTitleRef:", new: "postTitleRef:,forumPost" }]);
    });

    it("the gate takes exactly that edit of features.ts, and refuses any other", () => {
        expect(fileRule(FEATURES_FILE)).toBe("features");
        const head = patches.replace("find: \"postTitleRef:\",", "find: \"postTitleRef:,forumPost\",");
        const changes = findChanges(ts, patches, head)!;
        const good = findFeaturesUpdate(features, [{ old: "postTitleRef:", new: "postTitleRef:,forumPost" }]).text;
        expect(judgeFeatures(ts, features, good, changes)).toBeNull();
        expect(judgeFeatures(ts, features, good.replace("\"forum-title\"]", "\"bio\"]"), changes)).toMatch(/changes more than/);
        expect(judgeFeatures(ts, features, features.replace("Profile bios", "Bios"), [])).toMatch(/only to follow a changed find/);
    });

    it("the CLI edits a working tree after a fix, exit 0, and 3 when there is nothing to follow", () => {
        const dir = mkdtempSync(join(tmpdir(), "subline-features-"));
        const g = (...a: string[]) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" });
        mkdirSync(join(dir, "src", "userplugins", "vcTranslate", "surfaces"), { recursive: true });
        mkdirSync(join(dir, "relay", "src"), { recursive: true });
        writeFileSync(join(dir, SURFACES_FILE), patches);
        writeFileSync(join(dir, FEATURES_FILE), features);
        g("init", "-q"); g("add", "."); g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
        const run = () => spawnSync(process.execPath, [join(ROOT, "scripts", "patchFix.mjs"), "features", "--repo", dir, "--base", "HEAD"], { encoding: "utf8" });
        expect(run().status).toBe(3);
        writeFileSync(join(dir, SURFACES_FILE), patches.replace("find: \"forum-tag-\",", "find: \"forum-tag-v2-\","));
        const r = run();
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toContain("forum-tag- -> forum-tag-v2-");
        expect(keysOf(readFileSync(join(dir, FEATURES_FILE), "utf8"))).toContain("forum-tag-v2-");
    });

    it("patch-fix.yml runs it before the commit and takes features.ts with the fix", () => {
        const { source } = load("patch-fix.yml");
        const step = source.indexOf("scripts/patchFix.mjs\" features --repo . --base HEAD");
        expect(step).toBeGreaterThan(-1);
        expect(source.indexOf("git add -u -- src/userplugins/vcTranslate installer/scripts/vencordRewrites.mjs relay/src/features.ts")).toBeGreaterThan(step);
    });
});

/* ===================================== early live fixes (2026-12-11) == */

describe("early: a Canary or PTB break of the live code gets a live fix gated on all three channels", () => {
    const row = (channel: string) => ({ channel, build: 1, plugin: "VcTranslate", find: "x", why: "", features: [] });
    const builds = { stable: 660103, ptb: 661871, canary: 661900 };
    it("earlyScope: early when nothing fails on a CHECKED Stable; never when Stable fails or was not checked", () => {
        expect(earlyScope([row("canary")], builds)).toBe("early");
        expect(earlyScope([row("ptb")], builds)).toBe("early");
        expect(earlyScope([row("ptb"), row("canary")], builds)).toBe("early");
        expect(earlyScope([row("stable"), row("canary")], builds)).toBeNull();
        expect(earlyScope([row("canary")], { ptb: 1, canary: 2 })).toBeNull();
        expect(earlyScope([], builds)).toBeNull();
    });
    it("the event carries scope early", () => {
        const base = { kind: "candidate", id: "live-0.2.10-1", target: "live", runUrl: "https://github.com/surfer05/subline-dev/actions/runs/1" };
        expect(eventPayload({ ...base, scope: "early" }).scope).toBe("early");
    });
    it("a fix due for live on any channel; main keeps Stable or PTB", () => {
        expect(needVerdict([row("canary")], { canary: true })).toBe(0);
        expect(needVerdict([row("canary")])).toBe(3);
    });

    const { wf } = load("patch-fix.yml");
    const fix = wf.jobs.fix.steps as Array<Record<string, any>>;
    const byId = (id: string) => fix.find(s => s.id === id)!;
    it("patch-fix.yml: a live run counts any channel, sets scope from its own check, and drills it only by hand", () => {
        const need = byId("need").run as string;
        expect(need).toContain('{ [ "$CANARY" = true ] || [ "$TARGET" = live ] || [ "$TARGET" = drill ]; } && canary=(--canary)');
        expect(need).toContain('if [ "$TARGET" = live ] || { [ "$TARGET" = drill ] && [ "$EARLY" = true ]; }; then');
        expect(need).toContain('scope --failing "$RUNNER_TEMP/failing.json"');
        // No second fix while one is out or waiting: the scope is set before the waiting-draft check, which still ends the run.
        expect(need.indexOf("scope --failing")).toBeLessThan(need.indexOf("The waiting fix $draft passes on every channel: nothing new to do."));
        expect(wf.on.workflow_dispatch.inputs.early).toEqual(expect.objectContaining({ type: "boolean", default: false }));
        expect(wf.jobs.fix.outputs.scope).toBe("${{ steps.need.outputs.scope }}");
        expect(wf.jobs.gate.env.SCOPE).toBe("${{ needs.fix.outputs.scope }}");
        expect(wf.jobs.gate.steps.find((s: any) => s.name === "Tell the relay").run).toContain('[ "$SCOPE" = early ] && scope=(--scope early)');
        expect(fix.find(s => s.name === "Tell the relay (needs a person, or a pipeline defect)")!.run).toContain('[ "$SCOPE" = early ] && extra=(--scope early)');
        // The gate the relay counts on: every channel's bundle is checked.
        expect(wf.jobs.gate.steps.find((s: any) => s.id === "bundle").run).toContain('--bundle "stable=$RUNNER_TEMP/b/stable" --bundle "ptb=$RUNNER_TEMP/b/ptb" --bundle "canary=$RUNNER_TEMP/b/canary"');
    });
});
