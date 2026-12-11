/**
 * The daily patch check (ci/public/workflows/patch-check.yml) and its report
 * script (scripts/patchCheckReport.mjs). The workflow is parsed as YAML and
 * held to what the owner relies on: it runs daily and by hand, checks all
 * three channels with the shipped build, needs no secret, pins every action,
 * opens no issue (2026-12-05: GitHub sends the owner no mail) and keeps the
 * last report in the Actions cache, and always ends green.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CHANNEL_ORIGINS, originFor } from "../../scripts/checkPatches.mjs";
import { channelResult, ISSUE_TITLE, liveLine, newGroups, NO_CODE_SHA, parseChannels, parseSignature, readBranches, relayPayload, renderReport, verdict, type BranchResults, type ChannelResult } from "../../scripts/patchCheckReport.mjs";
import { RELEASE_FEED_URL } from "../src/helper/feed";

const ROOT = join(import.meta.dirname, "..", "..");
const WORKFLOW = join(ROOT, "ci", "public", "workflows", "patch-check.yml");

// js-yaml is not a direct dependency; electron-builder carries it.
const req = createRequire(import.meta.url);
const yaml = createRequire(req.resolve("electron-builder"))("js-yaml") as { load: (s: string) => any; };

const source = readFileSync(WORKFLOW, "utf8");
const wf = yaml.load(source);
const steps: Array<Record<string, any>> = wf.jobs.check.steps;
const runs = steps.map(s => String(s.run ?? "")).join("\n");
const names = steps.map(s => String(s.name ?? ""));

describe("the patch check workflow", () => {
    // js-yaml reads the bare `on` key as true under YAML 1.1 rules; GitHub reads it as "on".
    const on = wf.on ?? wf[true as any];
    const step = (name: string) => {
        const s = steps.find(x => x.name === name);
        expect(s, name).toBeDefined();
        return s!;
    };
    const relaySrc = readFileSync(join(ROOT, "relay", "src", "watch.ts"), "utf8");

    it("parses, runs daily and by hand", () => {
        expect(on.schedule).toHaveLength(1);
        expect(on.schedule[0].cron).toMatch(/^\d+ \d+ \* \* \*$/);
        expect(on).toHaveProperty("workflow_dispatch");
    });

    it("takes exactly the inputs the relay's dispatch sends, with the spec's defaults", () => {
        // The relay's dispatch body (relay/src/watch.ts): inputs { dispatch_id, channels }.
        const sent = /inputs: \{ dispatch_id: id, channels: channels\.join\(","\) \}/.test(relaySrc);
        expect(sent).toBe(true);
        expect(relaySrc).toMatch(/actions\/workflows\/\$\{workflow\}\/dispatches/);
        const inputs = on.workflow_dispatch.inputs;
        // GitHub refuses a dispatch carrying an input the workflow does not declare (422).
        expect(Object.keys(inputs).sort()).toEqual(["channels", "dispatch_id"]);
        expect(inputs.dispatch_id).toMatchObject({ type: "string", required: false, default: "" });
        expect(inputs.channels).toMatchObject({ type: "string", required: false, default: "stable,ptb,canary" });
    });

    it("never pastes an input into a script (no expression injection)", () => {
        for (const s of steps) expect(String(s.run ?? "")).not.toMatch(/\$\{\{\s*(inputs|github\.event)/);
    });

    it("asks for nothing but reading the code and starting the fix workflow; the relay secret goes to the relay step only", () => {
        expect(wf.permissions).toEqual({ contents: "read", actions: "write" });
        const secrets = [...source.matchAll(/secrets\.([A-Z_]+)/g)].map(m => m[1]);
        // DEV_PUSH_TOKEN only checks out the private code (public CI repo, 2026-12-11).
        expect(secrets).toEqual(["DEV_PUSH_TOKEN", "WATCH_REPORT_SECRET"]);
        expect(step("Check out").with.token).toBe("${{ secrets.DEV_PUSH_TOKEN }}");
        for (const s of steps.filter(x => x.name !== "Check out")) expect(JSON.stringify(s)).not.toContain("DEV_PUSH_TOKEN");
        const relay = step("Report to the relay");
        expect(relay.env.WATCH_REPORT_SECRET).toBe("${{ secrets.WATCH_REPORT_SECRET }}");
        for (const s of steps.filter(x => x !== relay)) expect(JSON.stringify(s)).not.toContain("WATCH_REPORT_SECRET");
    });

    it("starts patch-fix.yml only for a NEW failure, once per target the helper names", () => {
        const start = step("Start a fix for a new Stable or PTB failure");
        expect(start.if).toBe("always() && steps.report.outputs.state == 'new'");
        expect(start.run).toContain("node scripts/patchFix.mjs targets --dir patch-check");
        expect(start.run).toContain('gh workflow run patch-fix.yml -f target="$t"');
    });

    it("a NEW failure on main's Canary alone starts a fix for main with canary=true (owner decision 2026-11-24)", () => {
        expect(step("Write the report").run).toContain("--new-out patch-check/new-groups.txt");
        const start = step("Start a fix for a new Stable or PTB failure");
        expect(start.run).toContain("--canary-new patch-check/new-groups.txt");
        expect(start.run).toContain('if [ "$t" = main-canary ]; then');
        expect(start.run).toContain("gh workflow run patch-fix.yml -f target=main -f canary=true");
        // Never live for Canary: the only canary dispatch is target main.
        expect(start.run).not.toMatch(/target=live[^\n]*canary/);
    });

    it("pins every action to a full commit SHA", () => {
        const uses = steps.filter(s => s.uses).map(s => String(s.uses));
        expect(uses.length).toBeGreaterThan(0);
        for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+(\/[\w.-]+)*@[0-9a-f]{40}$/);
    });

    it("fetches every branch and tag, lists main and the live release (the code of the version the feed serves), and builds and checks each one separately", () => {
        expect(step("Check out").with["fetch-depth"]).toBe(0);
        expect(step("Check out").with["persist-credentials"]).toBe(false);
        const listStep = step("List main and the live release");
        const list = String(listStep.run);
        expect(list).toContain("refs/remotes/origin/main >");
        expect(list).not.toContain("release-*");
        expect(list).toContain("patch-check/branches.tsv");
        // The same feed every helper reads; a failed download leaves no feed file, never a partial one.
        expect(listStep.env.FEED_URL).toBe(RELEASE_FEED_URL);
        expect(list).toContain('-o patch-check/feed.json "$FEED_URL" || rm -f patch-check/feed.json');
        expect(list).toContain("node scripts/patchCheckReport.mjs --live patch-check");
        const loop = String(step("Build and check each branch").run);
        expect(loop).toContain("scripts/patchCheckReport.mjs --list-branches patch-check > patch-check/to-check.tsv");
        expect(loop).toContain("read -r b sha <&3");
        expect(loop).toContain("done 3< patch-check/to-check.tsv");
        // The commit itself ("live" is a tag, not a branch); a live with no code is never built.
        expect(loop).toMatch(/git worktree add --detach "\$wt" "\$sha"/);
        expect(loop).toContain(`if [ "$sha" = ${NO_CODE_SHA} ]; then`);
        expect(loop).toContain("cat patch-check/live-why.txt");
        expect(loop).toContain("node installer/scripts/buildMod.mjs");
        expect(loop).toMatch(/for ch in \$CHANNELS; do/);
        expect(loop).toContain("scripts/checkPatches.mjs --vencord \"$wt/installer/build/vencord\" --channel \"$ch\" --json > \"$out/$ch.json\"");
        expect(loop).toContain("echo $? > \"$out/$ch.code\"");
        // A branch that does not build is "check could not run" on each channel, never silence.
        expect(loop).toMatch(/echo 2 > "\$out\/\$ch\.code"/);
        expect(loop).toContain("git worktree remove --force \"$wt\"");
        // The same TypeScript the installer locks, at the repo root.
        const lock = readFileSync(join(ROOT, "installer", "pnpm-lock.yaml"), "utf8");
        const tsVersion = /\n  typescript@(\d+\.\d+\.\d+):/.exec(lock)?.[1];
        expect(tsVersion).toBeDefined();
        expect(runs).toContain(`typescript@${tsVersion}`);
    });

    it("checks only the channels asked for, validated, and all three by default", () => {
        const choose = step("Choose the channels");
        expect(choose.env.CHANNELS_INPUT).toBe("${{ inputs.channels || 'stable,ptb,canary' }}");
        expect(String(choose.run)).toContain("scripts/patchCheckReport.mjs --channels \"$CHANNELS_INPUT\"");
        expect(step("Build and check each branch").env.CHANNELS).toBe("${{ steps.channels.outputs.list }}");
    });

    it("writes one report over every branch", () => {
        expect(String(step("Write the report").run)).toContain("scripts/patchCheckReport.mjs --dir patch-check --channels \"$CHANNELS\" --seen patch-check/seen.md --out patch-check/report.md");
    });

    it("opens, writes and closes no issue; keeps the last report in the Actions cache; the run always ends green", () => {
        // Each of these mails the owner: none is left.
        for (const verb of ["create", "edit", "close", "comment", "reopen"]) expect(runs).not.toContain(`gh issue ${verb}`);
        // The public repo's issues are never read: anyone can open one there.
        expect(runs).not.toContain("gh issue");
        expect(runs).not.toContain(ISSUE_TITLE);
        const restore = step("Restore the last report (what the relay was already told)");
        expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
        expect(restore.with).toEqual({ path: ".patch-check-record/seen.md", key: "patch-check-seen-${{ github.run_id }}-${{ github.run_attempt }}", "restore-keys": "patch-check-seen-" });
        const save = step("Save the record");
        expect(save.uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
        // Save and restore name the same path (the cache version hashes it) and the same key.
        expect(save.with).toEqual({ path: restore.with.path, key: restore.with.key });
        expect(save.if).toBe("always() && steps.record.outcome == 'success'");
        const report = String(step("Write the report").run);
        expect(step("Write the report").env.RESTORED).toBe("${{ steps.seen.outputs.cache-matched-key }}");
        expect(report).toContain("cp .patch-check-record/seen.md patch-check/seen.md");
        expect(report.indexOf("cp .patch-check-record/seen.md")).toBeGreaterThan(report.indexOf('if [ -n "$RESTORED" ]'));
        expect(report.indexOf("cp .patch-check-record/seen.md")).toBeLessThan(report.indexOf("node scripts/patchCheckReport.mjs"));
        for (const m of ["0) state=clean", "3) state=known", "4) state=new", "*) state=error"]) expect(report).toContain(m);
        // The next run's "seen": this report, or empty after a clean run; a report that could not be made keeps the last record.
        const record = step("Keep this report for the next run");
        expect(record.if).toBe("always() && (steps.report.outputs.state == 'known' || steps.report.outputs.state == 'new' || steps.report.outputs.state == 'clean')");
        expect(String(record.run)).toContain('if [ "$STATE" = clean ]; then : > .patch-check-record/seen.md; else cp patch-check/report.md .patch-check-record/seen.md; fi');
        expect(names.indexOf("Save the record")).toBeGreaterThan(names.indexOf("Keep this report for the next run"));
        expect(wf.jobs.check["continue-on-error"]).toBe(true);
        const last = steps[steps.length - 1]!;
        expect(last.if).toBe("always() && (steps.report.outputs.state == 'new' || steps.report.outputs.state == 'error')");
        // Told: the step is green. Not told: the step fails (the run stays green, continue-on-error) and the summary says so.
        expect(last.env.TOLD).toBe("${{ steps.relay.outputs.told }}");
        expect(String(last.run)).toMatch(/if \[ "\$TOLD" = true \]; then[^\n]*exit 0; fi\n[\s\S]*GITHUB_STEP_SUMMARY[\s\S]*exit 1/);
        expect(String(step("Report to the relay").run).trimEnd().endsWith('echo "told=true" >> "$GITHUB_OUTPUT"')).toBe(true);
        expect(runs).not.toContain("Still failing");
        for (const s of steps.filter(x => String(x.run ?? "").includes("gh issue"))) {
            expect(s.env.GH_TOKEN).toBe("${{ github.token }}");
        }
    });

    it("posts every result to the relay, always, and a failed post fails the job", () => {
        const relay = step("Report to the relay");
        const run = String(relay.run);
        expect(relay.if).toBe("always()");
        // Before the final fail step, so it runs on a failing check too.
        expect(steps.indexOf(relay)).toBeLessThan(steps.length - 1);
        expect(relay.env.RELAY_REPORT_URL).toBe("https://relay.subline.page/v1/watch/report");
        expect(relay.env.DISPATCH_ID).toBe("${{ inputs.dispatch_id }}");
        expect(run).toContain("scripts/patchCheckReport.mjs --dir patch-check --channels \"$CHANNELS\" --relay-payload patch-check/relay.json");
        expect(run).toMatch(/curl [^\n]*--fail-with-body/);
        expect(run).toMatch(/--max-time 20/);
        expect(run).toMatch(/--retry 3/);
        expect(run).toContain("--data-binary @patch-check/relay.json");
        expect(run).toContain("scripts/patchCheckReport.mjs --relay-answer patch-check/relay-answer.json");
        // A failed post is an error annotation and a non-zero exit.
        expect(run).toMatch(/::error[^\n]*relay[\s\S]*exit 1/);
        // A missing secret: a warning, the step skips (the relay's 26 h alarm then fires).
        expect(run).toMatch(/if \[ -z "\$WATCH_REPORT_SECRET" \]; then\s+echo "::warning/);
    });

    it("never prints the secret: header from stdin, no tracing, never echoed", () => {
        const run = String(step("Report to the relay").run);
        expect(run).not.toMatch(/set -x|set -o xtrace|bash -x/);
        // The only uses of the secret: the empty test, and printf into curl's stdin (-H @-).
        const uses = run.split("\n").filter(l => /\$\{?WATCH_REPORT_SECRET/.test(l));
        expect(uses).toHaveLength(2);
        expect(uses[0]).toMatch(/^\s*if \[ -z "\$WATCH_REPORT_SECRET" \]; then$/);
        expect(uses[1]).toMatch(/^\s*printf 'authorization: Bearer %s\\n' "\$WATCH_REPORT_SECRET" \| curl /);
        expect(uses[1]).toContain("-H @-");
        expect(run).not.toMatch(/echo[^\n]*\$\{?WATCH_REPORT_SECRET/);
        expect(source).not.toMatch(/set -x/);
    });

    it("keeps one run group, never cancelling a pending run", () => {
        expect(wf.concurrency).toEqual({ group: "patch-check", "cancel-in-progress": false });
    });

    it("states its Actions budget against GitHub Free", () => {
        expect(source).toMatch(/2,000 min\/month/);
        expect(source).toMatch(/expected/i);
        expect(source).toMatch(/worst case/i);
        expect(source).not.toContain("\u2014");
    });
});

describe("checkPatches --channel", () => {
    it("knows the three channels' origins and nothing else", () => {
        expect(originFor("stable")).toBe("https://discord.com");
        expect(originFor("ptb")).toBe("https://ptb.discord.com");
        expect(originFor("canary")).toBe("https://canary.discord.com");
        expect(originFor("beta")).toBeNull();
        expect(originFor("__proto__")).toBeNull();
        expect(Object.keys(CHANNEL_ORIGINS)).toEqual(["stable", "ptb", "canary"]);
    });
});

describe("patchCheckReport", () => {
    let dir = "";
    afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

    const SHA_MAIN = "a".repeat(40);
    const SHA_REL = "b".repeat(40);

    function write(branch: string, channel: string, code: number | null, rows: unknown[] | null, err = "", build: number | null = 637268) {
        mkdirSync(join(dir, branch), { recursive: true });
        if (code !== null) writeFileSync(join(dir, branch, `${channel}.code`), `${code}\n`);
        writeFileSync(join(dir, branch, `${channel}.err`), err);
        writeFileSync(join(dir, branch, `${channel}.json`), rows === null ? "" : JSON.stringify({ ok: code === 0, build, rows }));
    }
    function branches(lines: string) {
        writeFileSync(join(dir, "branches.tsv"), lines);
    }

    const okRow = { plugin: "VcTranslate", find: "forum-tag-", ok: true, active: true, why: "", features: ["forum-tag"] };
    const badRow = { plugin: "VcTranslate", find: "friendsSinceDate:", ok: false, active: true, why: "match had no effect", features: ["name-profile"] };
    const offRow = { plugin: "ServerListAPI", find: "x|y", ok: false, active: false, why: "find matched 0 modules", features: [] };
    const all = (b: string) => ["stable", "ptb", "canary"].map(c => channelResult(join(dir, b), c));

    it("passes when every channel of every branch passed", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        for (const b of ["main", "release-0.2.8"]) for (const ch of ["stable", "ptb", "canary"]) write(b, ch, 0, [okRow, offRow]);
        const out = renderReport([{ branch: "main", sha: SHA_MAIN, results: all("main") }, { branch: "release-0.2.8", sha: SHA_REL, results: all("release-0.2.8") }], { date: "2026-10-08" });
        expect(out.failed).toBe(false);
        expect(out.markdown).toContain("All Subline patches apply on main, release-0.2.8 (stable, ptb, canary; 2026-10-08).");
        expect(out.markdown).toContain("## Branch main");
        expect(out.markdown).toContain("## Branch release-0.2.8");
    });

    it("names the failing branch and lists only the ACTIVE failing patches", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        for (const ch of ["stable", "ptb", "canary"]) write("main", ch, 0, [okRow]);
        write("release-0.2.8", "stable", 0, [okRow]);
        write("release-0.2.8", "canary", 1, [okRow, badRow, offRow]);
        const out = renderReport([
            { branch: "main", sha: SHA_MAIN, results: all("main") },
            { branch: "release-0.2.8", sha: SHA_REL, results: [channelResult(join(dir, "release-0.2.8"), "stable"), channelResult(join(dir, "release-0.2.8"), "canary")] }
        ], { runUrl: "https://example.test/run/1" });
        expect(out.failed).toBe(true);
        expect(out.markdown).toContain("Failing: release-0.2.8.");
        expect(out.markdown).toContain("| canary | FAIL (1) | 2 |");
        expect(out.markdown).toContain("### release-0.2.8: canary");
        expect(out.markdown).toContain("| VcTranslate | `friendsSinceDate:` | match had no effect |");
        expect(out.markdown).not.toContain("ServerListAPI");
        expect(out.markdown).toContain("Run: https://example.test/run/1");
        expect(out.markdown).not.toContain("\u2014");
    });

    it("a check that could not run is a failure, with its error", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        write("main", "stable", 2, null, "checkPatches: download https://discord.com/app failed: HTTP 503");
        const r = channelResult(join(dir, "main"), "stable");
        expect(r.state).toBe("error");
        const out = renderReport([{ branch: "main", sha: SHA_MAIN, results: [r] }]);
        expect(out.failed).toBe(true);
        expect(out.markdown).toContain("check could not run");
        expect(out.markdown).toContain("HTTP 503");
    });

    it("a missing exit code reads as a failure, never as a pass", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        write("main", "stable", null, [okRow]);
        expect(channelResult(join(dir, "main"), "stable").state).toBe("error");
        // A branch directory that does not exist at all (its build failed before any file).
        expect(channelResult(join(dir, "release-x"), "ptb").state).toBe("error");
    });

    it("reads the build number and the features of failing rows", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        write("main", "canary", 1, [okRow, badRow], "", 640001);
        const r = channelResult(join(dir, "main"), "canary");
        expect(r.build).toBe(640001);
        expect(r.failing).toEqual([{ plugin: "VcTranslate", find: "friendsSinceDate:", why: "match had no effect", features: ["name-profile"] }]);
    });

    it("a table cell cannot break the table", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        write("main", "ptb", 1, [{ ...badRow, find: "a|b\nc" }]);
        const out = renderReport([{ branch: "main", sha: SHA_MAIN, results: [channelResult(join(dir, "main"), "ptb")] }]);
        expect(out.markdown).toContain("`a\\|b c`");
    });

    it("reads branches.tsv: valid names and SHAs only, main first, at most 10", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        const rel = Array.from({ length: 12 }, (_, i) => `release-0.3.${i}\t${"c".repeat(40)}`);
        branches([`release-0.2.8\t${SHA_REL}`, `main\t${SHA_MAIN}`, "release-bad/name\t" + "d".repeat(40), `release-short\tabc`, ...rel, ""].join("\n"));
        const out = readBranches(dir);
        expect(out[0]).toEqual({ name: "main", sha: SHA_MAIN });
        expect(out).toHaveLength(10);
        expect(out.map(b => b.name)).not.toContain("release-bad/name");
        expect(out.map(b => b.name)).not.toContain("release-short");
    });

    it("keeps the NEWEST release branches when there are too many", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        const rel = ["release-0.2.9", "release-0.2.10", "release-0.2.8"].map(n => `${n}\t${SHA_REL}`);
        branches([...rel, `main\t${SHA_MAIN}`].join("\n"));
        expect(readBranches(dir).map(b => b.name)).toEqual(["main", "release-0.2.10", "release-0.2.9", "release-0.2.8"]);
        const many = Array.from({ length: 11 }, (_, i) => `release-0.4.${i}\t${SHA_REL}`);
        branches([`main\t${SHA_MAIN}`, ...many].join("\n"));
        const kept = readBranches(dir).map(b => b.name);
        expect(kept).toHaveLength(10);
        expect(kept).toContain("release-0.4.10");
        expect(kept).not.toContain("release-0.4.0");
        expect(kept).not.toContain("release-0.4.1");
    });

    it("zero release branches still reports main", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        branches(`main\t${SHA_MAIN}\n`);
        expect(readBranches(dir)).toEqual([{ name: "main", sha: SHA_MAIN }]);
    });

    it("reads live with its version, after main and before any release branch", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        branches([`release-0.2.8\t${SHA_REL}`, `live\t${SHA_REL}\t0.2.9`, `main\t${SHA_MAIN}`, `live\t${"e".repeat(40)}\t0.3.0`].join("\n"));
        expect(readBranches(dir)).toEqual([{ name: "main", sha: SHA_MAIN }, { name: "live", sha: SHA_REL, version: "0.2.9" }, { name: "release-0.2.8", sha: SHA_REL }]);
        branches(`live\t${SHA_REL}\t0.2.9; rm -rf /\nlively\t${SHA_REL}`);
        expect(readBranches(dir)).toEqual([{ name: "live", sha: SHA_REL }]);
    });

    describe("liveLine: the code of the version the feed serves", () => {
        const TAG_SHA = "c".repeat(40);
        const feed = (over: Record<string, unknown> = {}) => JSON.stringify({ format: 1, product: "subline", buildId: "2d04d6f5c57bdfb9", pluginVersion: "0.2.9", ...over });
        const git = (tags: Record<string, string>, stamps: Record<string, string>) => (args: string[]) => {
            if (args[0] === "rev-parse") { const m = /^refs\/tags\/(v[\d.]+)\^\{commit\}$/.exec(args[3]!); if (m && tags[m[1]!]) return tags[m[1]!] + "\n"; throw new Error("exit 1"); }
            if (args[0] === "show") { const sha = args[1]!.split(":")[0]!; if (stamps[sha]) return `export const BUILD_ID = "${stamps[sha]}";\n`; throw new Error("exit 128"); }
            throw new Error("unexpected git " + args.join(" "));
        };
        const good = git({ "v0.2.9": TAG_SHA }, { [TAG_SHA]: "2d04d6f5c57bdfb9" });

        it("the tag v<version>, when its build is the feed's", () => {
            expect(liveLine(feed(), good)).toEqual({ line: `live\t${TAG_SHA}\t0.2.9`, why: "" });
        });

        it.each([
            ["no feed file (the download failed)", "", /Could not read the update feed/],
            ["not JSON", "<html>rate limited</html>", /Could not read the update feed/],
            ["another product", feed({ product: "other" }), /Could not read the update feed/],
            ["a bad version", feed({ pluginVersion: "0.2.9; rm -rf /" }), /no valid version/],
            ["a bad build id", feed({ buildId: "XYZ" }), /no valid build id for 0\.2\.9/]
        ])("%s: live is 'check could not run', with the reason", (_, text, why) => {
            const out = liveLine(text, good);
            expect(out.line.split("\t").slice(0, 2)).toEqual(["live", NO_CODE_SHA]);
            expect(out.why).toMatch(why);
        });

        it("no tag for the live version (a release without its tag): says how to add it", () => {
            const out = liveLine(feed({ pluginVersion: "0.2.10" }), good);
            expect(out.line).toBe(`live\t${NO_CODE_SHA}\t0.2.10`);
            expect(out.why).toContain("git tag v0.2.10");
        });

        it("a tag on the wrong commit (another build) is never checked as live", () => {
            const out = liveLine(feed(), git({ "v0.2.9": TAG_SHA }, { [TAG_SHA]: "9b65391de07da00e" }));
            expect(out.line.split("\t")[1]).toBe(NO_CODE_SHA);
            expect(out.why).toBe("Tag v0.2.9 is build 9b65391de07da00e, but the update feed serves build 2d04d6f5c57bdfb9. Move the tag to the commit that was released.");
        });

        it("--live appends the line and the reason, and always exits 0", () => {
            dir = mkdtempSync(join(tmpdir(), "pcr-"));
            branches(`main\t${SHA_MAIN}`);
            const script = join(ROOT, "scripts", "patchCheckReport.mjs");
            execFileSync(process.execPath, [script, "--live", dir], { encoding: "utf8", stdio: "pipe" });
            expect(readFileSync(join(dir, "branches.tsv"), "utf8")).toBe(`main\t${SHA_MAIN}\nlive\t${NO_CODE_SHA}\n`);
            expect(readFileSync(join(dir, "live-why.txt"), "utf8")).toMatch(/^Could not read the update feed/);
            expect(readBranches(dir).map(b => [b.name, b.sha])).toEqual([["main", SHA_MAIN], ["live", NO_CODE_SHA]]);
            const listed = execFileSync(process.execPath, [script, "--list-branches", dir], { encoding: "utf8" });
            expect(listed).toBe(`main\t${SHA_MAIN}\nlive\t${NO_CODE_SHA}\n`);
        });

        it("the dev repo has the tag of the release users run now (v0.2.9), on build 2d04d6f5c57bdfb9", () => {
            const run = (args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
            let tagged = true;
            try { run(["rev-parse", "--verify", "--quiet", "refs/tags/v0.2.9^{commit}"]); } catch { tagged = false; }
            if (!tagged) return; // A shallow checkout without tags (CI) cannot tell.
            expect(liveLine(feed(), run).why).toBe("");
        });
    });

    it("a report names live by the version users have, and a live with no code as such", () => {
        dir = mkdtempSync(join(tmpdir(), "pcr-"));
        write("live", "ptb", 2, null, "The code of the live release was not found:\nThe dev repo has no tag v0.2.10");
        const md = renderReport([
            { branch: "main", sha: SHA_MAIN, results: [channelResult(join(dir, "main"), "ptb")] },
            { branch: "live", sha: NO_CODE_SHA, version: "0.2.10", results: [channelResult(join(dir, "live"), "ptb")] }
        ], { date: "2026-11-03" }).markdown;
        expect(md).toContain("## Branch live (the code of Subline 0.2.10 that users have)");
        expect(md).toContain("Its code was not found.");
        expect(md).toContain("The dev repo has no tag v0.2.10");
        const sent = relayPayload([{ branch: "live", sha: SHA_REL, version: "0.2.9", results: [channelResult(join(dir, "live"), "ptb")] }], { runId: 1, attempt: 1, event: "schedule", dispatchId: "", finishedAt: "2026-11-03T12:00:00Z" });
        expect(sent.branches).toEqual([{ name: "live", sha: SHA_REL, version: "0.2.9" }]);
    });

    it("parses the channels input strictly", () => {
        expect(parseChannels("stable,ptb,canary")).toEqual(["stable", "ptb", "canary"]);
        expect(parseChannels("canary,ptb")).toEqual(["ptb", "canary"]);
        expect(parseChannels(" canary , canary ")).toEqual(["canary"]);
        expect(parseChannels("")).toBeNull();
        expect(parseChannels("stable,beta")).toBeNull();
        expect(parseChannels("stable;rm -rf /")).toBeNull();
    });

    // The live run of 2026-10-15 failed here: "Choose the channels" prints
    // the list space separated into steps.channels.outputs.list, and every
    // later step passes that back as --channels. The report never reached
    // the relay, and a false "patch check failing" issue opened.
    it("takes back the list it prints, as the later workflow steps pass it", () => {
        const script = join(__dirname, "..", "..", "scripts", "patchCheckReport.mjs");
        for (const input of ["stable,ptb,canary", "canary", "ptb,stable"]) {
            const printed = execFileSync(process.execPath, [script, "--channels", input], { encoding: "utf8" }).trim();
            expect(parseChannels(printed)).toEqual(parseChannels(input));
        }
        expect(parseChannels("stable ptb canary")).toEqual(["stable", "ptb", "canary"]);
        expect(parseChannels("stable\tptb")).toEqual(["stable", "ptb"]);
        expect(parseChannels("stable beta")).toBeNull();
        expect(parseChannels("stable; rm -rf /")).toBeNull();
    });
});

/*
 * One email per new problem, never per run: the job fails only when the
 * failing set holds something the open issue did not report. Each simulated
 * run sees the issue's text from before it; then the issue holds its report
 * (or is closed when clean).
 */
describe("when the patch check emails", () => {
    const SHA = "a".repeat(40);
    const A = { plugin: "VcTranslate", find: "friendsSinceDate:", why: "match had no effect", features: ["name-profile"] };
    const B = { plugin: "VcTranslate", find: "forum-tag-", why: "find matches no module", features: ["forum-tag"] };
    const pass = (channel: string): ChannelResult => ({ channel, state: "pass", failing: [], error: "", checked: 143, build: 1 });
    const fail = (channel: string, ...failing: typeof A[]): ChannelResult => ({ channel, state: "fail", failing, error: "", checked: 143, build: 1 });
    const error = (channel: string): ChannelResult => ({ channel, state: "error", failing: [], error: "HTTP 503", checked: 0, build: null });
    const main = (...results: ChannelResult[]): BranchResults[] => [{ branch: "main", sha: SHA, results }];

    /** The state of each run in order ("new" fails the job). */
    function runs(...each: BranchResults[][]) {
        let body: string | null = null;
        return each.map(branches => {
            const out = renderReport(branches, { date: "2026-10-25", seen: body });
            body = out.state === "clean" ? null : out.markdown;
            return out.state;
        });
    }
    const all = (r: ChannelResult) => ["stable", "ptb", "canary"].map(c => (c === r.channel ? r : pass(c)));

    it("newGroups names exactly the branch/channel groups that made a run new", () => {
        const first = renderReport(main(...all(fail("canary", A))), { date: "2026-10-25", seen: null });
        expect(newGroups(verdict(main(...all(fail("canary", A))), null))).toEqual(["main/canary"]);
        // The same Canary failure again: nothing new. A Stable failure joins: only main/stable is new.
        expect(newGroups(verdict(main(...all(fail("canary", A))), first.markdown))).toEqual([]);
        expect(newGroups(verdict(main(fail("stable", B), pass("ptb"), fail("canary", A)), first.markdown))).toEqual(["main/stable"]);
        // A second patch on Canary: main/canary is new again.
        expect(newGroups(verdict(main(...all(fail("canary", A, B))), first.markdown))).toEqual(["main/canary"]);
    });

    it("the first failure ever fails the job; the same failure 10 more runs never does", () => {
        expect(runs(...Array(11).fill(main(...all(fail("canary", A)))))).toEqual(["new", ...Array(10).fill("known")]);
    });

    it("a second plugin breaking while the first is broken fails once", () => {
        const one = main(...all(fail("canary", A)));
        const two = main(...all(fail("canary", A, B)));
        expect(runs(one, one, two, two, two)).toEqual(["new", "known", "new", "known", "known"]);
    });

    it("the same patch breaking on a second channel is new; fewer failures are not", () => {
        const one = main(fail("stable", A), pass("ptb"), pass("canary"));
        const both = main(fail("stable", A), pass("ptb"), fail("canary", A));
        expect(runs(one, both, one, one)).toEqual(["new", "new", "known", "known"]);
    });

    it("fixed (issue closed), then breaking again fails again", () => {
        const broken = main(...all(fail("canary", A)));
        const fixed = main(pass("stable"), pass("ptb"), pass("canary"));
        expect(runs(broken, broken, fixed, broken, broken)).toEqual(["new", "known", "clean", "new", "known"]);
    });

    it("an issue body without its signature (edited) counts everything as new: fails once", () => {
        const broken = main(...all(fail("canary", A)));
        const first = renderReport(broken, { seen: null });
        const edited = first.markdown.replace(/<!-- patch-check-signature[^>]*-->/, "");
        expect(renderReport(broken, { seen: edited }).state).toBe("new");
        expect(renderReport(broken, { seen: first.markdown.replace("v1 main", "v1 m@in") }).state).toBe("new");
        expect(renderReport(broken, { seen: "" }).state).toBe("new");
    });

    it("a check that could not run is its own problem: new once, then known", () => {
        const down = main(error("stable"), pass("ptb"), pass("canary"));
        expect(runs(down, down, down)).toEqual(["new", "known", "known"]);
    });

    it("a download blip during a known failure emails no one, and the failure stays recorded", () => {
        const broken = main(...all(fail("canary", A)));
        const blip = main(pass("stable"), pass("ptb"), error("canary"));
        expect(runs(broken, blip, broken, blip, broken)).toEqual(["new", "known", "known", "known", "known"]);
    });

    it("a check error turned into a real failure is new", () => {
        const down = main(...all(error("canary")));
        const broken = main(...all(fail("canary", A)));
        expect(runs(down, broken, broken)).toEqual(["new", "new", "known"]);
    });

    it("a relay dispatch checking one channel neither re-alerts nor closes a failure on another", () => {
        const full = main(fail("stable", A), pass("ptb"), pass("canary"));
        const canaryOnly = main(pass("canary"));
        expect(runs(full, canaryOnly, canaryOnly, full)).toEqual(["new", "known", "known", "known"]);
        // The carried failure is said, not hidden.
        const md = renderReport(canaryOnly, { seen: renderReport(full, {}).markdown }).markdown;
        expect(md).toContain("Still failing from an earlier run");
        expect(md).toContain("main: stable: 1 failing patch(es)");
        // ... and once Stable is checked and passes, the issue closes.
        expect(runs(full, canaryOnly, main(pass("stable")))).toEqual(["new", "known", "clean"]);
    });

    it("a deleted release branch drops out of the set", () => {
        const two: BranchResults[] = [{ branch: "main", sha: SHA, results: [pass("stable")] }, { branch: "release-0.2.8", sha: SHA, results: [fail("stable", A)] }];
        expect(runs(two, main(pass("stable")))).toEqual(["new", "clean"]);
    });

    it("the switch from release-0.2.8 to live: the same failures stay known (no email), a new one is new, and a fix closes the issue", () => {
        const old: BranchResults[] = [{ branch: "main", sha: SHA, results: [pass("ptb")] }, { branch: "release-0.2.8", sha: SHA, results: [fail("ptb", A)] }];
        const live = (r: ChannelResult): BranchResults[] => [{ branch: "main", sha: SHA, results: [pass("ptb")] }, { branch: "live", sha: SHA, version: "0.2.9", results: [r] }];
        expect(runs(old, live(fail("ptb", A)), live(fail("ptb", A)))).toEqual(["new", "known", "known"]);
        expect(runs(old, live(fail("ptb", A, B)))).toEqual(["new", "new"]);
        expect(runs(old, live(fail("ptb", A)), live(pass("ptb")))).toEqual(["new", "known", "clean"]);
        // Only once: when the issue already knows live, a stale release group does not speak for it.
        const md = renderReport(old, {}).markdown;
        const withLive = renderReport(live(pass("ptb")), { seen: md }).markdown;
        expect(verdict(live(fail("ptb", A)), withLive).state).toBe("new");
    });

    it("marks the failing patches new to the issue", () => {
        const first = renderReport(main(fail("canary", A)), {}).markdown;
        const md = renderReport(main(fail("canary", A, B)), { seen: first }).markdown;
        expect(md).toContain("|  | VcTranslate | `friendsSinceDate:` |");
        expect(md).toContain("| NEW | VcTranslate | `forum-tag-` |");
    });

    it("worst case: every patch failing on 10 branches x 3 channels stays under GitHub's 65,536-character body, and repeats stay known", () => {
        const many = Array.from({ length: 200 }, (_, i) => ({ plugin: "VcTranslate", find: `find number ${i} ${"x".repeat(150)}`, why: "y".repeat(150), features: [] }));
        const branches: BranchResults[] = ["main", ...Array.from({ length: 9 }, (_, i) => `release-0.2.${i}`)].map(b => ({
            branch: b, sha: SHA, results: ["stable", "ptb", "canary"].map(c => fail(c, ...many))
        }));
        const first = renderReport(branches, {});
        expect(first.markdown.length).toBeLessThan(65_536);
        expect(first.state).toBe("new");
        expect(renderReport(branches, { seen: first.markdown }).state).toBe("known");
        expect(Object.keys(parseSignature(first.markdown)!)).toHaveLength(30);
        // A 201st failing patch past the stored hashes still counts as new.
        const more = branches.map(b => ({ ...b, results: b.results.map(r => ({ ...r, failing: [...r.failing, { ...A, find: "one more" }] })) }));
        expect(verdict(more, first.markdown).state).toBe("new");
    });
});
