/**
 * The public CI repo (subline-page/subline-ci, 2026-12-11): every check and
 * auto-fix workflow runs there on free runners. The files live in
 * ci/public/workflows/ and sync-subline-ci.sh copies them to its
 * .github/workflows/. They check out the PRIVATE code of surfer05/subline-dev
 * (sparse: never relay/ or docs/ beyond two named paths) with DEV_PUSH_TOKEN,
 * push fixes back there, and only strangers' triggers are impossible.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HARNESS_FORMAT } from "../../scripts/firstStartCases.mjs";
import { FALLBACK_SUFFIX } from "../../scripts/firstStartRetry.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const DIR = join(ROOT, "ci", "public", "workflows");
const req = createRequire(import.meta.url);
// js-yaml is not a direct dependency; electron-builder carries it.
const yaml = createRequire(req.resolve("electron-builder"))("js-yaml") as { load: (s: string) => any; };
const files = readdirSync(DIR).filter(f => f.endsWith(".yml")).sort();
const load = (f: string) => { const source = readFileSync(join(DIR, f), "utf8"); return { source, wf: yaml.load(source) as Record<string, any> }; };
const SPARSE = "git sparse-checkout set --no-cone /installer/ /src/ /scripts/ /.github/scripts/ /package.json /tsconfig.json /relay/src/features.ts /docs/release-notes/";

describe("ci/public/workflows (run in subline-page/subline-ci)", () => {
    it("holds every check and auto-fix workflow, and none of them is left in .github/workflows", () => {
        expect(files).toEqual(["boot-check.yml", "boot-guard-check.yml", "compat-candidate.yml", "discord-host-watch.yml", "discord-update-first-start.yml",
            "keepalive.yml", "live-boot.yml", "patch-check.yml", "patch-fix-drill.yml", "patch-fix-publish.yml", "patch-fix.yml", "push-token-check.yml", "release-publish.yml", "secrets-check.yml", "store-upload.yml", "vencord-watch.yml"]);
        const priv = readdirSync(join(ROOT, ".github", "workflows"));
        for (const f of files) expect(priv, f).not.toContain(f);
    });

    for (const f of files) describe(f, () => {
        const { source, wf } = load(f);
        const on = wf.on ?? wf[true as any];
        const jobs = Object.entries(wf.jobs as Record<string, any>);

        it("starts only by hand, by the relay (workflow_dispatch) or on a schedule: no trigger a stranger can fire", () => {
            for (const k of Object.keys(on)) expect(["workflow_dispatch", "schedule"], k).toContain(k);
            expect(wf.permissions?.issues, "issues").toBeUndefined();
            expect(source).not.toContain("gh issue");
        });

        it("always ends green (job-level continue-on-error)", () => {
            for (const [name, job] of jobs) expect([true, "${{ inputs.strict != 'true' }}"], name).toContain(job["continue-on-error"]);
        });

        it("checks out either the private dev repo (sparse, token not kept) or this public repo (no token)", () => {
            for (const [, job] of jobs) {
                const steps = job.steps as Array<Record<string, any>>;
                steps.forEach((s, i) => {
                    if (!String(s.uses ?? "").startsWith("actions/checkout@")) return;
                    expect(s.with["persist-credentials"] ?? true, `${f} ${s.name}`).toBe(f === "keepalive.yml");
                    if (s.with.repository === undefined) { expect(s.with.token).toBeUndefined(); return; }
                    expect(s.with.repository).toBe("surfer05/subline-dev");
                    expect(s.with.token).toBe("${{ secrets.DEV_PUSH_TOKEN }}");
                    expect(s.with["sparse-checkout"]).toBeUndefined();
                    // The very next step keeps only the client code in the work tree, under the same condition.
                    const next = steps[i + 1]!;
                    expect(next.run, `${f}: the step after ${s.name}`).toBe(SPARSE);
                    expect(next.if).toBe(s.if);
                });
            }
        });

        it("writes code, branches, tags and drafts only to the dev repo, with DEV_PUSH_TOKEN", () => {
            expect(source).not.toContain("secrets.DEV_PUSH_TOKEN || github.token");
            expect(source).not.toMatch(/https:\/\/github\.com\/\$GH_REPO\.git/);
            expect(source).not.toMatch(/\bgh release (create|delete|upload)\b[^\n]*-R "\$GITHUB_REPOSITORY"/);
            for (const m of source.matchAll(/push --quiet[^\n]*"https:\/\/github\.com\/(\$\w+)\.git"/g)) expect(m[1]).toBe("$DEV_REPO");
            if (/\$DEV_REPO\b|env\.DEV_REPO/.test(source)) expect(wf.env?.DEV_REPO).toBe("surfer05/subline-dev");
            // This repo's own token never writes code (keepalive's one empty commit aside).
            if (f !== "keepalive.yml") for (const [name, job] of jobs) expect([wf.permissions?.contents, job.permissions?.contents], name).not.toContain("write");
        });

        it("never pastes a secret into a script", () => {
            for (const [, job] of jobs) for (const s of job.steps as Array<Record<string, any>>) expect(String(s.run ?? "")).not.toMatch(/\$\{\{\s*secrets\./);
            // A token turned into a basic-auth header is masked at once (GitHub masks only the secret itself).
            for (const m of source.matchAll(/auth=\$\(printf 'x-access-token:%s'[^\n]*\n([^\n]*)/g)) expect(m[1]!.trim()).toMatch(/^echo "::add-mask::\$auth"/);
        });
    });

    it("keeps today's schedules, and runs macOS or Windows only in the first-start check", () => {
        const crons = Object.fromEntries(files.map(f => [f, ((load(f).wf.on ?? load(f).wf[true as any]).schedule ?? []).map((x: any) => x.cron)]));
        expect(crons).toMatchObject({
            "patch-check.yml": ["23 5 * * *"], "discord-host-watch.yml": ["*/15 * * * *"], "live-boot.yml": ["41 11 * * *"],
            "vencord-watch.yml": ["47 2,14 * * *"], "keepalive.yml": ["29 6 * * 1"], "patch-fix-drill.yml": ["37 7 * * 0"]
        });
        for (const f of files) for (const [name, job] of Object.entries(load(f).wf.jobs as Record<string, any>)) {
            const os = String(job["runs-on"]);
            // The macOS cases take their runner image from an input (the main queue and the second one).
            const macInput = { mac: "mac_runner", mac_fallback: "mac_fallback_runner" }[name];
            if (f === "discord-update-first-start.yml" && macInput) {
                expect(os).toBe(`\${{ inputs.${macInput} }}`);
                expect((load(f).wf.on ?? load(f).wf[true as any]).workflow_dispatch.inputs[macInput].default).toMatch(/^macos-/);
            } else if (f === "discord-update-first-start.yml" && name === "win") expect(os).toMatch(/^windows-/);
            else expect(os, `${f} ${name}`).toMatch(/^ubuntu-/);
        }
    });

    it("the Discord update check: every update path on its own runner, the model's reading, one verdict that always runs; no verdict from searching files", () => {
        const { source, wf } = load("discord-update-first-start.yml");
        const inputs = (wf.on ?? wf[true as any]).workflow_dispatch.inputs;
        // GitHub allows at most 25 workflow_dispatch inputs (10 until its change of 2025-12-04).
        expect(Object.keys(inputs).length).toBeLessThanOrEqual(25);
        expect(JSON.parse(inputs.cases.default)).toEqual(["cold", "running", "tray", "killed"]);
        for (const os of ["mac", "win"]) {
            expect(wf.jobs[os].strategy.matrix.case).toBe("${{ fromJSON(inputs.cases) }}");
            expect(wf.jobs[os].strategy["fail-fast"]).toBe(false);
        }
        expect(wf.jobs.reading.strategy.matrix.os).toBe("${{ fromJSON(inputs.oses) }}");
        expect(source).toContain("anthropics/claude-code-action@");
        // A failed build still reaches the verdict and the relay.
        expect(wf.jobs.verdict.if).toBe("always()");
        expect(wf.jobs.verdict.needs).toEqual(["build", "mac", "mac_fallback", "win", "reading"]);
        // The second macOS queue: a case whose job got no runner runs at once on another runner image.
        // Its job has the name the re-run decision looks for, runs only the starved cases, and is the
        // same check as job mac (the same steps; only the image named in runner.txt differs).
        expect(wf.jobs.mac_fallback.name).toBe("mac ${{ matrix.case }}" + FALLBACK_SUFFIX);
        expect(wf.jobs.mac_fallback.strategy.matrix.case).toBe("${{ fromJSON(needs.mac_starved.outputs.cases) }}");
        expect(wf.jobs.mac_fallback.needs).toEqual(["build", "mac_starved"]);
        expect(wf.jobs.mac_fallback.if).toContain("needs.mac_starved.outputs.cases != '[]'");
        expect(JSON.parse(JSON.stringify(wf.jobs.mac_fallback.steps).replaceAll("inputs.mac_fallback_runner", "inputs.mac_runner"))).toEqual(wf.jobs.mac.steps);
        expect(inputs.mac_fallback_runner.default).not.toBe(inputs.mac_runner.default);
        expect(wf.jobs.mac_starved.needs).toEqual(["build", "mac"]);
        expect(wf.jobs.mac_starved.if).toMatch(/^always\(\) && /);
        expect(wf.jobs.mac_starved.permissions).toEqual({ contents: "read", actions: "read" });
        expect(source).toContain('node scripts/firstStartRetry.mjs starved --run "$GITHUB_RUN_ID" --attempt "$GITHUB_RUN_ATTEMPT" --os mac --cases "$CASES"');
        // The drill (mac_runner none) skips the main queue.
        expect(wf.jobs.mac.if).toContain("inputs.mac_runner != 'none'");
        expect(source).toContain("node scripts/firstStartVerdict.mjs");
        // Owner order 2026-12-21: no grep verdict on the built mod.
        expect(source).not.toMatch(/grep -q/);
        // The watch's memory comes only after the relay was told (review of 7b78ff0, item 6).
        const steps = wf.jobs.verdict.steps as Array<Record<string, any>>;
        const relay = steps.findIndex(s => s.id === "relay");
        const told = steps.findIndex(s => String(s.with?.name ?? "").startsWith("watch-told-"));
        expect(relay).toBeGreaterThan(-1);
        expect(told).toBe(relay + 1);
        expect(steps[told]!.if).toBe("inputs.watch_key != '' && steps.relay.outputs.outcome != ''");
        // The check's scripts must be the format this workflow needs (the order of a change).
        expect(source).toContain("m.HARNESS_FORMAT >= " + HARNESS_FORMAT);
        // The watch key carries the Subline version after "+": the host is the part before it.
        expect(source).toContain('H="${KEY%%+*}"; NEW="${H##*-}"');
        // A re-run attempt (release-publish.yml re-runs case jobs that got no runner) replaces every artifact:
        // the newest attempt wins (actions/toolkit#1592: re-runs keep same-name artifacts; ids are not in time order).
        const uploads = Object.values(wf.jobs as Record<string, any>).flatMap((j: any) => j.steps as Array<Record<string, any>>).filter(s => String(s.uses ?? "").startsWith("actions/upload-artifact@"));
        expect(uploads.length).toBe(7);
        for (const u of uploads) expect(u.with.overwrite, u.with.name).toBe(true);
    });

    it("the host watch: every 15 minutes, no budget, the live code", () => {
        const { source } = load("discord-host-watch.yml");
        const script = readFileSync(join(ROOT, ".github", "scripts", "discordHostWatch.mjs"), "utf8");
        for (const gone of ["CAP", "STABLE_RESERVE", "EARLY_GAP_DAYS", "COST", "billed", "next/release-0.2.15"]) expect(script, gone).not.toContain(gone);
        expect(script).toContain("liveLine(");
        expect(source).toContain("fetch-depth: 0");
        expect(source).not.toContain("HOST_WATCH_CODE_REF");
        // A watch that could not look mails only when it repeats (review of 7b78ff0, item 8).
        expect(source).toContain("node .github/scripts/hostWatchBroken.mjs");
        // An unreadable manifest fails the watch step (after starting the others), so the broken-watch streak hears it;
        // the hosts given up on are told even then (review round 4, B2).
        const { wf } = load("discord-host-watch.yml");
        const steps = wf.jobs.watch.steps as Array<Record<string, any>>;
        expect(steps.find(s => s.name === "Tell the relay about hosts given up on")!.if).toBe("always() && inputs.dry_run != 'true'");
        expect(steps.find(s => String(s.name).startsWith("Tell the relay that the watch could not look"))!.if).toBe("failure() && steps.watch.outcome == 'failure' && inputs.dry_run != 'true'");
        expect(script).toContain("process.exitCode = 1");
        expect(wf.jobs.watch["continue-on-error"]).toBe(true);
        expect(source).not.toContain("update-unsure-watch-");
    });

    it("keepalive: one empty commit on this repo when main had none for 45 days, before GitHub's 60", () => {
        const { source, wf } = load("keepalive.yml");
        expect(wf.permissions).toEqual({ contents: "write" });
        expect(source).not.toContain("secrets.");
        expect(source).not.toContain("subline-dev");
        const run = String(wf.jobs.keepalive.steps[1].run);
        expect(run).toContain('if [ "$age" -lt 45 ]; then');
        expect(run).toContain("commit --allow-empty");
        expect(run).toContain("git push --quiet origin HEAD:main");
    });

    it("the relay starts the check and the publish in this repo, and the drill reaches the publish dry run", () => {
        const wrangler = readFileSync(join(ROOT, "relay", "wrangler.jsonc"), "utf8");
        expect(wrangler).toMatch(/"WATCH_REPO": "subline-page\/subline-ci"/);
        const pub = load("patch-fix-publish.yml").source;
        expect(pub).toContain("DRY_RUN=1 bash scripts/publish-hotfix.sh");
        // The draft the publish reads is where patch-fix.yml made it: the dev repo.
        const draft = (load("patch-fix-publish.yml").wf.jobs.publish.steps as any[]).find(s => s.id === "draft");
        expect(draft.env).toMatchObject({ GH_TOKEN: "${{ secrets.DEV_PUSH_TOKEN }}", GH_REPO: "${{ env.DEV_REPO }}" });
    });

    it("sync-subline-ci.sh copies these files to the public repo's .github/workflows and checks they match", () => {
        const sync = readFileSync(join(ROOT, "sync-subline-ci.sh"), "utf8");
        expect(sync).toContain('DEV="$HOME/dev/discord-translate"');
        expect(sync).toMatch(/archive HEAD installer src scripts package\.json tsconfig\.json \.github\/scripts ci\/public\/workflows /);
        expect(sync).toContain('mv "$OUT"/ci/public/workflows/*.yml "$OUT/.github/workflows/"');
        expect(sync).toContain('rev-parse HEAD:ci/public/workflows');
        expect(sync).toContain("merge --ff-only -q FETCH_HEAD");
        expect(sync).toContain('[ -d "$OUT/relay" ] && stop');
    });
    it("a new test failure gets one more run, one file at a time, before it refuses a fix (timing flakes, drill 48811790497)", () => {
        const { source } = load("compat-candidate.yml");
        expect(source).toContain("--no-file-parallelism");
        expect(source).toContain("-again.json");
        // patch-fix.yml: scripts/testGate.mjs, up to 3 more runs of a newly failing file alone.
        expect(load("patch-fix.yml").source).toContain("node scripts/testGate.mjs");
        const gate = readFileSync(join(ROOT, "scripts", "testGate.mjs"), "utf8");
        expect(gate).toContain('["--no-file-parallelism"]');
        expect(gate).toContain("export const RETRIES = 3;");
    });
    it("the weekly drill starts every kind of break; each runs the whole track to a dry-run publish", () => {
        const { wf } = load("patch-fix-drill.yml");
        const run = String(wf.jobs.start.steps[0].run);
        expect(wf.jobs.start.env.KINDS).toBe("${{ inputs.kinds || 'find vencord helper multi rewrite' }}");
        expect(run).toContain('gh workflow run patch-fix.yml -f target=drill -f drill="$k"');
        // rewrite: upstream changed code a live Vencord rewrite targets; the compat track on the newest Vencord, always a dry run.
        expect(run).toContain("gh workflow run compat-candidate.yml -f reason=drill -f dry_run=true");
        expect(wf.jobs.start.permissions).toEqual({ contents: "read", actions: "write" });
    });
});

