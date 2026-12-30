/**
 * The Vencord watch (scripts/vencordWatch.mjs, .github/workflows/vencord-watch.yml):
 * a fix upstream for a Discord change reaches users only in a build from a
 * newer pin. On 2026-10-13 every toast crashed Discord while Vencord's fix
 * (017d8b1) sat upstream for four days.
 *
 * Urgency is never a title regex (owner order 2026-11-22: bb38ebd "fix Vesktop
 * Rich Presence" and d350ab4 "fix reporter", both only in a Vesktop-only file,
 * mailed the owner at 2 AM). A model reads each shipped commit; these tests
 * pin the build facts, the record, and what a judge that fails may do: never
 * a mail the first time, never "not urgent".
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { NOT_A_TRY_STEP } from "../../scripts/patchFix.mjs";
import * as watch from "../../scripts/vencordWatch.mjs";
import { commitsText, decide, EXIT, giveUpEvent, isShippedFile, judgeBrief, JUDGE_TRIES, MAX_JUDGE, parseVerdicts, pluginTarget, readRecord, replayReport, report, seenShas, shipCheck, shippedCommits, targetInKind, toJudge, writeRecord } from "../../scripts/vencordWatch.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WATCH = join(ROOT, "scripts", "vencordWatch.mjs");
const SHA = (c: string) => c.repeat(40);

describe("which upstream files ship (a build fact)", () => {
    it("Vencord's core, APIs, browser build, the plugin loader and kept plugins ship", () => {
        for (const f of ["src/webpack/common/utils.ts", "src/api/Notices.tsx", "src/utils/react.tsx", "browser/content.js", "src/plugins/index.ts",
            "packages/discord-types/src/toasts.d.ts", "src/plugins/_api/notices.ts", "src/plugins/_core/settings.tsx",
            "src/plugins/_api/badges/index.tsx"]) {
            expect(isShippedFile(f), f).toBe(true);
        }
    });

    it("dropped plugins, docs, CI, build scripts and the version bump do not", () => {
        for (const f of ["src/plugins/viewRaw/index.tsx", "src/plugins/clientTheme/index.tsx", "src/plugins/noDevtoolsWarning/index.ts", "src/plugins/arRPC.web/index.tsx", "README.md",
            ".github/workflows/build.yml", "package.json", "scripts/build/build.mjs", "src/userplugins/x/index.ts", null]) {
            expect(isShippedFile(f), String(f)).toBe(false);
        }
    });

    it("a plugin of a flavour Subline does not build never ships: .vesktop. and .dev. (2026-11-21, bb38ebd and d350ab4)", () => {
        expect(shipCheck("src/plugins/_core/vesktopPatches.vesktop.tsx")).toEqual({ shipped: false, why: expect.stringContaining("only in Vencord's vesktop build") });
        for (const f of ["src/plugins/_core/devCompanion.dev.tsx", "src/plugins/_api/foo.dev/index.ts", "src/plugins/_core/bar.vesktop/native.ts"]) expect(isShippedFile(f), f).toBe(false);
        // Flavours Subline does build: Discord desktop (.desktop., .discordDesktop.) and web (.web., .browser.).
        for (const f of ["src/plugins/_core/a.desktop.ts", "src/plugins/_core/b.discordDesktop.tsx", "src/plugins/_api/c.web.ts", "src/plugins/_api/d.browser/index.ts"]) expect(isShippedFile(f), f).toBe(true);
    });

    it("mirrors Vencord's globPlugins (scripts/build/common.mjs) and getPluginTarget (scripts/utils.mjs) exactly", () => {
        expect(pluginTarget("vesktopPatches.vesktop.tsx")).toBe("vesktop");
        expect(pluginTarget("arRPC.web")).toBe("web");
        expect(pluginTarget("settings.tsx")).toBeNull();
        // [target, discordDesktop, web, vesktop]: is the plugin in that build (IS_DEV and IS_REPORTER false)?
        const table: Array<[string | null, boolean, boolean, boolean]> = [
            [null, true, true, true], ["dev", false, false, false], ["web", false, true, true], ["browser", false, true, false],
            ["desktop", true, false, true], ["discordDesktop", true, false, false], ["vesktop", false, false, true]
        ];
        for (const [t, d, w, v] of table) expect([targetInKind(t, "discordDesktop"), targetInKind(t, "web"), targetInKind(t, "vesktop")], String(t)).toEqual([d, w, v]);
        expect(watch.BUILT_KINDS).toEqual(["discordDesktop", "web"]);
    });

    it("no title decides anything: the module has no urgency regex", () => {
        expect((watch as Record<string, unknown>).isUrgent).toBeUndefined();
        const src = readFileSync(WATCH, "utf8");
        expect(src).not.toMatch(/\\b\(fix\|/i);
        expect(src).not.toMatch(/\.test\((c\.)?title\)/);
    });
});

describe("the record in the issue body", () => {
    const rec = (o: Partial<{ verdicts: Record<string, { urgent: boolean; why: string }>; failures: Record<string, number>; mailed: string[] }> = {}) =>
        ({ verdicts: o.verdicts ?? {}, failures: o.failures ?? {}, mailed: new Set(o.mailed ?? []) });

    it("round-trips, and a reason holding --> or | cannot break the comment or the table", () => {
        const r = rec({ verdicts: { [SHA("a")]: { urgent: true, why: "Toasts crash --> Discord | badly" } }, failures: { [SHA("b")]: 2 }, mailed: [SHA("a")] });
        const text = writeRecord(r);
        expect(text.match(/-->/g)).toHaveLength(1);
        const back = readRecord(`table\n\n${text}\n`);
        expect(back.verdicts[SHA("a")]).toEqual({ urgent: true, why: "Toasts crash - -> Discord | badly" });
        expect(back.failures).toEqual({ [SHA("b")]: 2 });
        expect([...back.mailed]).toEqual([SHA("a")]);
    });

    it("no record, or a broken one: nothing judged; rows marked URGENT still count as mailed (the old issue #9)", () => {
        const old = "| URGENT NEW | [bb38ebd](https://github.com/Vendicated/Vencord/commit/bb38ebd193d0cb59b9ce5de786281ba501e2b698) | 2026-11-21 | fix Vesktop Rich Presence | x |\n"
            + "| NEW | [c579426](https://github.com/Vendicated/Vencord/commit/c579426cc4169e109c457337f8efa3c82762a0a3) | 2026-11-21 | Improve notice api | x |";
        for (const body of [old, `${old}\n<!-- vencord-watch-record {broken -->`, `${old}\n<!-- vencord-watch-record {"verdicts":{"zz":{"urgent":"yes"}}} -->`]) {
            const r = readRecord(body);
            expect(r.verdicts).toEqual({});
            expect([...r.mailed]).toEqual(["bb38ebd193d0cb59b9ce5de786281ba501e2b698"]);
        }
        expect(readRecord(null)).toEqual(rec());
    });
});

describe("the judge's answer", () => {
    const asked = [SHA("a"), SHA("b"), "abcdef0" + "1".repeat(33), "abcdef0" + "2".repeat(33)];
    it("kept only where whole; a short SHA counts when it names one asked commit", () => {
        const v = parseVerdicts(JSON.stringify({ verdicts: [
            { sha: SHA("a"), urgent: true, why: " Every toast\ncrashes Discord. " },
            { sha: "bbbbbbb", urgent: false, why: "Only Vesktop runs this." },
            { sha: "abcdef0", urgent: true, why: "ambiguous" },
            { sha: SHA("c"), urgent: true, why: "not asked" },
            { sha: SHA("a"), urgent: true, why: "the same again" }
        ] }), asked);
        expect([...v.entries()]).toEqual([[SHA("a"), { urgent: true, why: "Every toast crashes Discord." }], [SHA("b"), { urgent: false, why: "Only Vesktop runs this." }]]);
    });
    it("a wrong shape is no verdict, never 'not urgent'", () => {
        for (const raw of ["", "not json", "null", "{}", '{"verdicts":"x"}', JSON.stringify({ verdicts: [{ sha: SHA("a"), urgent: "false", why: "x" }] }),
            JSON.stringify({ verdicts: [{ sha: SHA("a"), urgent: false }] }), JSON.stringify({ verdicts: [{ sha: SHA("a"), urgent: false, why: "  " }] }),
            JSON.stringify({ verdicts: [{ sha: "abc", urgent: false, why: "too short a sha" }] })]) {
            expect(parseVerdicts(raw, asked).size, raw).toBe(0);
        }
    });
    it("two different verdicts for one commit: none for it", () => {
        const v = parseVerdicts({ verdicts: [{ sha: SHA("a"), urgent: true, why: "x" }, { sha: "aaaaaaaa", urgent: false, why: "y" }, { sha: SHA("b"), urgent: false, why: "z" }] }, asked);
        expect([...v.keys()]).toEqual([SHA("b")]);
    });
});

/*
 * Runs in order. Each run: the shipped commits, the issue body before it, the
 * judge (a function of the asked SHAs, or "fail"), and whether the relay took
 * the mail (the issue is written only then, as in the workflow).
 */
describe("when the owner is emailed", () => {
    const pin = { commit: SHA("0"), version: "1.15.18" };
    const c = (x: string, title = `commit ${x}`) => ({ sha: SHA(x), title, date: "2026-11-21T00:00:00Z", files: ["src/api/Notices.tsx"] });
    type Judge = "fail" | ((asked: string[]) => unknown);
    const say = (map: Record<string, boolean>) => (asked: string[]) => ({ verdicts: asked.filter(s => s[0]! in map).map(s => ({ sha: s, urgent: map[s[0]!], why: `why ${s[0]}` })) });

    function runs(...steps: Array<{ commits: ReturnType<typeof c>[]; judge: Judge; relay?: boolean }>) {
        let body: string | null = null;
        return steps.map(({ commits, judge, relay = true }) => {
            const shipped = shippedCommits(commits);
            const record = readRecord(body);
            const asked = toJudge(shipped, record);
            const raw = asked.length && judge !== "fail" ? judge(asked) : null;
            const d = decide({ shipped, record, asked, verdicts: raw == null ? new Map() : parseVerdicts(raw, asked) });
            const mailOk = d.outcome !== "notify" || relay;
            if (d.outcome === "clean") body = null;
            else if (mailOk) body = report(pin, SHA("f"), shipped, d.record, seenShas(body));
            return { outcome: d.outcome, asked: asked.length, giveUp: d.giveUp.map(g => g.sha[0]), urgent: d.urgent.filter(u => u.isNew).map(u => u.sha[0]) };
        });
    }

    it("an urgent verdict mails once; the commit is never judged or mailed again", () => {
        const r = runs({ commits: [c("a")], judge: say({ a: true }) }, ...Array(5).fill({ commits: [c("a")], judge: () => { throw new Error("judged twice"); } }));
        expect(r.map(x => x.outcome)).toEqual(["notify", "changed", "changed", "changed", "changed", "changed"]);
        expect(r.map(x => x.asked)).toEqual([1, 0, 0, 0, 0, 0]);
    });

    it("a not-urgent verdict never mails", () => {
        expect(runs({ commits: [c("a")], judge: say({ a: false }) }, { commits: [c("a")], judge: "fail" }).map(x => x.outcome)).toEqual(["changed", "changed"]);
    });

    it("a judge that fails: no mail, retried every run, one give-up mail at the 3rd failure only, and a later urgent verdict still mails", () => {
        const fail = { commits: [c("a")], judge: "fail" as Judge };
        const r = runs(fail, fail, fail, fail, { commits: [c("a")], judge: say({ a: true }) });
        expect(r.map(x => x.outcome)).toEqual(["changed", "changed", "changed", "changed", "notify"]);
        expect(r.map(x => x.asked)).toEqual([1, 1, 1, 1, 1]);
        expect(r.map(x => x.giveUp)).toEqual([[], [], ["a"], [], []]);
        expect(JUDGE_TRIES).toBe(3);
    });

    it("an answer that leaves a commit out: that one is a failure, the others are judged", () => {
        const r = runs({ commits: [c("a"), c("b")], judge: say({ a: false }) }, { commits: [c("a"), c("b")], judge: say({ b: true }) });
        expect(r.map(x => [x.outcome, x.asked])).toEqual([["changed", 2], ["notify", 1]]);
        expect(r[1]!.urgent).toEqual(["b"]);
    });

    it("the relay could not be told: the issue keeps its old record, so the next run judges and mails again", () => {
        const r = runs({ commits: [c("a")], judge: say({ a: true }), relay: false }, { commits: [c("a")], judge: say({ a: true }) }, { commits: [c("a")], judge: "fail" });
        expect(r.map(x => x.outcome)).toEqual(["notify", "notify", "changed"]);
    });

    it("a second urgent commit while the first is recorded mails once, only for itself", () => {
        const r = runs({ commits: [c("a")], judge: say({ a: true }) }, { commits: [c("a"), c("b")], judge: say({ b: true }) }, { commits: [c("a"), c("b")], judge: "fail" });
        expect(r.map(x => [x.outcome, x.urgent])).toEqual([["notify", ["a"]], ["notify", ["b"]], ["changed", []]]);
    });

    it("the pin caught up (issue closed), then a new urgent commit: mails again", () => {
        expect(runs({ commits: [c("a")], judge: say({ a: true }) }, { commits: [], judge: "fail" }, { commits: [c("b")], judge: say({ b: true }) }).map(x => x.outcome)).toEqual(["notify", "clean", "notify"]);
    });

    it("2026-11-21 replayed: the two Vesktop-only commits are not shipped, so nothing is judged and nothing mails", () => {
        const vesktop = (x: string, title: string) => ({ ...c(x, title), files: ["src/plugins/_core/vesktopPatches.vesktop.tsx"] });
        expect(runs({ commits: [vesktop("b", "fix Vesktop Rich Presence"), vesktop("d", "fix reporter")], judge: () => { throw new Error("judged"); } })).toEqual([{ outcome: "clean", asked: 0, giveUp: [], urgent: [] }]);
    });

    it("more than MAX_JUDGE new commits: the oldest are judged first, the rest wait without a failed try", () => {
        const many = Array.from({ length: MAX_JUDGE + 3 }, (_, i) => ({ ...c("a"), sha: i.toString(16).padStart(2, "0").repeat(20) }));
        const shipped = shippedCommits(many);
        const record = readRecord("");
        const asked = toJudge(shipped, record);
        expect(asked).toEqual(many.slice(0, MAX_JUDGE).map(m => m.sha));
        const d = decide({ shipped, record, asked });
        expect(Object.keys(d.record.failures)).toEqual(asked);
    });

    it("exit codes: 0 clean, 3 changed, 4 notify (2 stays could-not-run)", () => {
        expect(EXIT).toEqual({ clean: 0, changed: 3, notify: 4 });
    });

    it("the give-up mail: a stable id per set of commits, the commits named, 'a person must read'", () => {
        const g = giveUpEvent([c("a", "Improve notice api")])!;
        expect(g.id).toMatch(/^watch-judge-failed-[0-9a-f]{16}$/);
        expect(g.id).toBe(giveUpEvent([c("a", "other title")])!.id);
        expect(g.reason).toContain(`aaaaaaa 'Improve notice api' (https://github.com/Vendicated/Vencord/commit/${SHA("a")})`);
        expect(g.reason).toContain("A person must read it");
        expect(giveUpEvent([])).toBeNull();
    });
});

describe("the report, the brief and the replay", () => {
    const pin = { commit: "a846785482f96c50f1160a04217e1e90283d2ec1", version: "1.15.18" };
    const commit = { sha: SHA("a"), title: "Fix | toasts", date: "2026-10-09T18:08:30Z", files: ["src/webpack/common/utils.ts", "src/plugins/viewRaw/index.tsx"], message: "Fix crash when showing a Toast message\n\nDiscord changed createToast.",
        diffs: [{ file: "src/webpack/common/utils.ts", status: "modified", additions: 1, deletions: 1, patch: "-old\n+new" }, { file: "src/plugins/viewRaw/index.tsx", patch: null }] };

    it("the issue body: each verdict's why, URGENT for urgent ones, the not-judged ones with their failed tries, the record last", () => {
        const shipped = shippedCommits([commit, { ...commit, sha: SHA("b"), title: "Other" }]);
        const text = report(pin, SHA("f"), shipped, { verdicts: { [SHA("a")]: { urgent: true, why: "Every toast crashes Discord." } }, failures: { [SHA("b")]: 2 }, mailed: new Set([SHA("a")]) });
        expect(text).toContain("2 commit(s), 1 urgent");
        expect(text).toMatch(/\| URGENT NEW \| \[aaaaaaa\][^\n]*\| Fix \\\| toasts \| Every toast crashes Discord\. \|/);
        expect(text).toContain("| not judged yet (2 failed tries) |");
        expect(text.trimEnd().split("\n").at(-1)).toMatch(/^<!-- vencord-watch-record \{.*\} -->$/);
        expect(report(pin, "16ec4ea838899706019e7f472e45f055070abeb1", [], readRecord(""))).toMatch(/^Vencord main \(16ec4ea\) has no change to shipped code/);
    });

    it("what the judge reads: the message, each file with whether it is in a Subline build, the diff", () => {
        const t = commitsText([commit]);
        expect(t).toContain("Discord changed createToast.");
        expect(t).toContain("- src/webpack/common/utils.ts (modified, +1 -1): IN a Subline build");
        expect(t).toContain("- src/plugins/viewRaw/index.tsx (modified, +0 -0): NOT in a Subline build: plugin viewRaw is removed");
        expect(t).toContain("-old\n+new");
        expect(t).toContain("(GitHub gave no text diff for this file)");
    });

    it("the brief asks the principle (a live Subline user hit without it), lists every commit and the answer's shape", () => {
        const b = judgeBrief([commit, { ...commit, sha: SHA("b") }], pin);
        expect(b).toContain("does a person running live Subline today");
        expect(b).toContain(`Vencord is pinned at ${pin.commit}`);
        expect(b).toContain("_api, _core");
        expect(b).not.toContain("clientTheme");
        // The code a Subline without the commit runs: each changed file before it, never the pin (which may hold the commit).
        expect(b).toContain("judge/before/<sha>/ holds each file a commit changes");
        expect(b).toContain("never against judge/vencord/ where they differ");
        // Discord's current code: the only place to see what the old code must still find.
        expect(b).toContain("judge/discord/ holds Discord's current web client");
        expect(b).toContain("a title that says \"fix\" proves nothing");
        expect(b).toContain(`- ${SHA("a")} Fix | toasts`);
        expect(b).toContain(`- ${SHA("b")} Fix | toasts`);
        expect(b).toContain('{"verdicts": [{"sha"');
    });

    it("a replay's summary: each commit's verdict, or NO VERDICT", () => {
        const r = replayReport([commit, { ...commit, sha: SHA("b") }], new Map([[SHA("a"), { urgent: true, why: "Toasts crash." }]]));
        expect(r).toContain("| aaaaaaa | Fix \\| toasts | URGENT | Toasts crash. |");
        expect(r).toContain("| bbbbbbb | Fix \\| toasts | NO VERDICT |");
    });
});

describe("decide, the command the workflow runs", () => {
    const pin = { commit: SHA("0"), version: "1.15.18" };
    const commits = [{ sha: SHA("a"), title: "A", date: "2026-11-21T00:00:00Z", files: ["src/api/Notices.tsx"] }];
    function run(verdicts: string | null, { seen = "", replay = false } = {}) {
        const dir = mkdtempSync(join(tmpdir(), "watch-"));
        writeFileSync(join(dir, "commits.json"), JSON.stringify({ replay, pin, head: SHA("f"), commits, ask: [SHA("a")] }));
        if (verdicts !== null) writeFileSync(join(dir, "v.json"), verdicts);
        writeFileSync(join(dir, "seen.md"), seen);
        const f = (n: string) => join(dir, n);
        const r = spawnSync(process.execPath, [WATCH, "decide", "--dir", dir, "--verdicts", f("v.json"), "--seen", f("seen.md"), "--out", f("out.md"), "--urgent", f("u.json"), "--giveup", f("g.json")], { encoding: "utf8" });
        return { status: r.status, stdout: r.stdout, out: readFileSync(f("out.md"), "utf8"), urgent: JSON.parse(readFileSync(f("u.json"), "utf8")), giveup: readFileSync(f("g.json"), "utf8") };
    }
    const yes = JSON.stringify({ verdicts: [{ sha: SHA("a"), urgent: true, why: "Banners never show." }] });

    it("urgent: exit 4, the urgent list carries the why", () => {
        const r = run(yes);
        expect(r.status).toBe(4);
        expect(r.urgent).toEqual([{ sha: SHA("a"), title: "A", why: "Banners never show.", isNew: true }]);
        expect(r.giveup).toBe("");
    });
    it("the judge failed (no output, empty output, not JSON): exit 3, nothing urgent, one failed try recorded", () => {
        for (const v of [null, "", "{oops"]) {
            const r = run(v);
            expect(r.status, String(v)).toBe(3);
            expect(r.urgent).toEqual([]);
            expect(readRecord(r.out).failures).toEqual({ [SHA("a")]: 1 });
        }
    });
    it("the third failed try: the give-up event is written", () => {
        const seen = writeRecord({ verdicts: {}, failures: { [SHA("a")]: 2 }, mailed: new Set() });
        const r = run(null, { seen });
        expect(r.status).toBe(3);
        expect(JSON.parse(r.giveup).id).toMatch(/^watch-judge-failed-/);
    });
    it("a replay: exit 0, verdicts in the summary and as annotations, nothing urgent, no give-up", () => {
        const r = run(yes, { replay: true });
        expect(r.status).toBe(0);
        expect(r.out).toContain("URGENT | Banners never show.");
        expect(r.stdout).toContain("::notice title=Judge aaaaaaa::urgent=true | Banners never show.");
        expect(r.urgent).toEqual([]);
        expect(r.giveup).toBe("");
    });
});

describe("the workflow", () => {
    const yml = readFileSync(join(ROOT, "ci/public/workflows/vencord-watch.yml"), "utf8");
    // js-yaml is not a direct dependency; electron-builder carries it.
    const req = createRequire(import.meta.url);
    const yaml = createRequire(req.resolve("electron-builder"))("js-yaml") as { load: (s: string) => any; };
    const wf = yaml.load(yml);
    const steps: Array<Record<string, any>> = wf.jobs.watch.steps;
    const step = (name: string) => steps.find(x => x.name === name)!;
    const byId = (id: string) => steps.find(x => x.id === id)!;
    const urgentMail = "Tell the relay about a new urgent fix (one mail)";
    const giveUpMail = "Tell the relay a commit could not be judged on 3 runs (one mail)";
    const failedMail = "Tell the relay when the watch itself failed";
    const names = steps.map(s => s.name);

    it("runs twice a day; each secret only in its steps; actions pinned; no inputs in scripts", () => {
        expect((wf.on ?? wf[true as any]).schedule[0].cron).toBe("47 2,14 * * *");
        // DEV_PUSH_TOKEN reads the private dev repo (public CI repo, 2026-12-11), never in the Claude step.
        expect(yml).not.toMatch(/secrets\.(?!WATCH_REPORT_SECRET|CLAUDE_CODE_OAUTH_TOKEN|DEV_PUSH_TOKEN)/);
        const withDev = steps.filter(s => JSON.stringify(s).includes("secrets.DEV_PUSH_TOKEN"));
        expect(withDev.map(s => s.id === "compat" ? "compat" : s.name)).toEqual(["Check out", "Replay: the Vencord pin of subline_ref", "compat"]);
        expect(JSON.stringify(steps.filter(s => String(s.uses ?? "").startsWith("anthropics/")))).not.toContain("DEV_PUSH_TOKEN");
        const withSecret = steps.filter(s => JSON.stringify(s).includes("secrets.WATCH_REPORT_SECRET"));
        expect(withSecret.map(s => s.name)).toEqual([urgentMail, giveUpMail, failedMail]);
        for (const s of withSecret) expect(s.run).toContain("printf 'authorization: Bearer %s\\n' \"$WATCH_REPORT_SECRET\" | curl");
        expect(steps.filter(s => JSON.stringify(s).includes("CLAUDE_CODE_OAUTH_TOKEN")).map(s => s.id)).toEqual(["judge"]);
        for (const uses of yml.match(/uses: \S+/g) ?? []) expect(uses).toMatch(/@[0-9a-f]{40}$/);
        for (const s of steps) expect(String(s.run ?? "")).not.toMatch(/\$\{\{\s*(inputs|github\.event|secrets|steps)/);
    });

    it("the judge: Claude Code as patch-fix.yml runs it, Sonnet, few turns, read-only tools, a JSON answer; it may fail without failing the run", () => {
        const j = byId("judge");
        expect(j.uses).toBe("anthropics/claude-code-action@4845bacbb38b3c4b15d948f035349786f678e068");
        expect(j["continue-on-error"]).toBe(true);
        expect(j.if).toBe("steps.collect.outputs.judge == 'true' && steps.src.outcome == 'success' && steps.discord.outcome == 'success'");
        expect(byId("discord")["continue-on-error"]).toBe(true);
        expect(byId("discord").run).toContain("scripts/vencordWatch.mjs discord --dir judge/discord");
        expect(j.with.prompt).toBe("${{ steps.collect.outputs.brief }}");
        const args = String(j.with.claude_args);
        expect(args).toContain("--model sonnet");
        expect(Number(/--max-turns (\d+)/.exec(args)![1])).toBeLessThanOrEqual(30);
        expect(args).toContain('--allowedTools "Read,Grep,Glob"');
        expect(args.match(/--allowedTools/g)).toHaveLength(1);
        const schema = JSON.parse(/--json-schema '([^']+)'/.exec(args)![1]!);
        expect(schema.properties.verdicts.items.required).toEqual(["sha", "urgent", "why"]);
        expect(byId("src")["continue-on-error"]).toBe(true);
    });

    it("collect, judge, then decide: the answer reaches decide through env, and decide maps its exit codes", () => {
        expect(names.indexOf("Compare")).toBeLessThan(names.indexOf("Judge each new commit (Claude Code, read-only)"));
        const c = String(step("Compare").run);
        expect(c.indexOf("cp .vencord-watch-record/seen.md seen.md")).toBeLessThan(c.indexOf("node scripts/vencordWatch.mjs collect --dir judge --seen seen.md"));
        expect(c).toContain('node scripts/vencordWatch.mjs collect --dir judge --shas "$JUDGE_SHAS"');
        // An unreadable record is "could not run", never "nothing seen" (that would re-judge and mail).
        expect(c).toMatch(/else[\s\S]*code=2/);
        // The record comes from the Actions cache only: the public repo's issues are never read (anyone can open one).
        expect(step("Compare").env.RESTORED).toBe("${{ steps.seen.outputs.cache-matched-key }}");
        expect(c).toContain("cp .vencord-watch-record/seen.md seen.md");
        expect(c).not.toContain("gh issue");
        const restore = byId("seen");
        expect(restore.uses).toMatch(/^actions\/cache\/restore@[0-9a-f]{40}$/);
        expect(restore.with).toEqual({ path: ".vencord-watch-record/seen.md", key: "vencord-watch-seen-${{ github.run_id }}-${{ github.run_attempt }}", "restore-keys": "vencord-watch-seen-" });
        expect(names.indexOf("Restore the record (what was judged and told)")).toBeLessThan(names.indexOf("Compare"));
        const d = byId("watch");
        expect(d.env.VERDICTS).toBe("${{ steps.judge.outputs.structured_output }}");
        expect(d["continue-on-error"]).toBeUndefined();
        const run = String(d.run);
        expect(run).toContain("node scripts/vencordWatch.mjs decide --dir judge --verdicts verdicts.json --seen seen.md --out watch.md --urgent urgent.json --giveup giveup.json");
        for (const m of [/0\) state=clean/, /3\) state=changed/, /4\) state=notify/, /\*\) state=error/]) expect(run).toMatch(m);
    });

    it("tells the relay only after decide said notify; the record is kept only after both, and no issue is ever written", () => {
        const mail = step(urgentMail);
        expect(mail.if).toBe("steps.watch.outputs.state == 'notify' && env.DRY_RUN != 'true' && env.JUDGE_SHAS == ''");
        expect(mail.run).toContain("node scripts/compat.mjs urgent-event --urgent urgent.json");
        const keep = "Keep the record for the next run";
        expect(names.indexOf(urgentMail)).toBeLessThan(names.indexOf(keep));
        expect(names.indexOf(giveUpMail)).toBeLessThan(names.indexOf(keep));
        expect(String(step(keep).run)).toContain('if [ "$STATE" = clean ]; then : > .vencord-watch-record/seen.md; else cp watch.md .vencord-watch-record/seen.md; fi');
        const save = step("Save the record");
        expect(save.if).toBe("steps.record.outcome == 'success'");
        expect(save.uses).toMatch(/^actions\/cache\/save@[0-9a-f]{40}$/);
        expect(save.with).toEqual({ path: byId("seen").with.path, key: byId("seen").with.key });
        // Each of these mails the owner: none is left. The run always ends green.
        for (const verb of ["create", "edit", "close", "comment", "reopen"]) expect(yml).not.toContain(`gh issue ${verb}`);
        expect(wf.jobs.watch["continue-on-error"]).toBe(true);
        expect(wf.permissions.issues).toBeUndefined();
        for (const n of [urgentMail, giveUpMail, keep]) {
            expect(step(n)["continue-on-error"], n).toBeUndefined();
            expect(String(step(n).if), n).not.toMatch(/always\(\)/);
        }
        const g = String(step(giveUpMail).run);
        expect(g.indexOf("[ -s giveup.json ] || {")).toBe(0);
        expect(g).toContain('node scripts/patchFix.mjs event --kind human --track watch --id "$id"');
    });

    it("a judge that did not finish is never a red run and never a could-not-run mail", () => {
        expect(String(step(failedMail).if)).not.toContain("judge");
        expect(String(step(failedMail).if)).not.toContain("src");
    });

    it("starts a candidate for an urgent fix live lacks: the tag, or the Vencord main commit; once per live release and tag or commit", () => {
        const c = byId("compat");
        expect(c.if).toBe("(steps.watch.outputs.state == 'changed' || steps.watch.outputs.state == 'notify') && env.JUDGE_SHAS == ''");
        expect(c["continue-on-error"]).toBe(true);
        const run = String(c.run);
        expect(run).toContain('node scripts/compat.mjs urgent-plan --urgent urgent.json --tag "$tag" --live "$livec" > plan.txt');
        expect(run).not.toContain("urgent-pick");
        expect(run).toContain('tag) want=(-f vencord_tag="$ref"); key="$ref"');
        expect(run).toContain('main) want=(-f vencord_commit="$ref"); key="main $ref"');
        expect(run).toContain('gh workflow run compat-candidate.yml -f reason=vencord-urgent "${want[@]}"');
        expect(run).toContain('contains(\\"(vencord-urgent) $key\\")');
        // Counted by its newest run; one that ended in a pipeline defect (the marker both fix tracks use) decided nothing.
        expect(run).toContain(`select(.name == "${NOT_A_TRY_STEP}" and .conclusion == "success")`);
        const compat = readFileSync(join(import.meta.dirname, "..", "..", "ci", "public", "workflows", "compat-candidate.yml"), "utf8");
        expect(compat).toContain(`- name: ${NOT_A_TRY_STEP}\n`);
        expect(run.indexOf("urgent-plan")).toBeLessThan(run.indexOf("gh workflow run"));
        // Could not plan: the step fails (no candidate); an unknown kind stops.
        expect(run).toMatch(/\[ "\$code" != 2 \] \|\| exit 1/);
        expect(run).toMatch(/\*\) echo "compat\.mjs urgent-plan printed an unknown kind[^\n]*exit 1 ;;/);
    });

    it("never starts a candidate while the next release is being prepared (2026-11-17, the machine 0.2.12)", () => {
        const run = String(byId("compat").run);
        const at = run.indexOf('node scripts/compat.mjs prepared --live "$V" --urgent urgent.json --tag "$tag" --repo "$DEV_REPO"');
        expect(at).toBeGreaterThan(run.indexOf("urgent-plan"));
        expect(at).toBeLessThan(run.indexOf('if [ "$DRY_RUN" = true ]'));
        expect(at).toBeLessThan(run.indexOf("compat-candidate.yml/runs"));
        expect(at).toBeLessThan(run.indexOf("gh workflow run"));
        expect(run.slice(at)).toMatch(/^[^\n]*\n\s*code=\$\?\n\s*set -e\n\s*\[ "\$code" = 0 \] \|\| exit 1/);
        expect(run).toMatch(/prepared\|prepared-lacks\|prepared-unread\)\n[^\n]*GITHUB_STEP_SUMMARY"\n[^\n]*started=\$state[^\n]*note=\$say[^\n]*\n\s*exit 0 ;;/);
        const m = String(step(urgentMail).run);
        expect(step(urgentMail).env.NOTE).toBe("${{ steps.compat.outputs.note }}");
        expect(m).toContain('prepared|prepared-lacks|prepared-unread) cand="$NOTE" ;;');
        expect(m.indexOf('cand="$NOTE"')).toBeLessThan(m.indexOf("*) cand="));
    });

    it("could-not-run mails the relay only from the day's first scheduled run, once a UTC day", () => {
        const f = step(failedMail);
        expect(f.if).toContain("always()");
        expect(f.if).toContain("env.DRY_RUN != 'true'");
        expect(String(f.run)).toContain('if [ "$EVENT" != schedule ] || [ "$(date -u +%H)" -ge 6 ]; then');
        expect(String(f.run)).toContain('--id "vencord-watch-$(date -u +%F)"');
    });

    it("a dry run changes no record and mails nothing; a replay also starts no candidate", () => {
        const inputs = (wf.on ?? wf[true as any]).workflow_dispatch.inputs;
        expect(inputs.dry_run.type).toBe("boolean");
        expect(inputs.judge_shas).toMatchObject({ type: "string", default: "" });
        expect(wf.jobs.watch.env.JUDGE_SHAS).toBe("${{ inputs.judge_shas }}");
        for (const n of ["Keep the record for the next run", urgentMail, giveUpMail, failedMail]) {
            expect(step(n).if, n).toContain("env.DRY_RUN != 'true'");
            expect(step(n).if, n).toContain("env.JUDGE_SHAS == ''");
        }
        expect(byId("compat").if).toContain("env.JUDGE_SHAS == ''");
        // subline_ref (a replay of history against the Subline of that time) acts only in a replay, and Decide runs on this branch's code.
        expect(inputs.subline_ref).toMatchObject({ type: "string", default: "" });
        const replay = steps.filter(x => String(x.name).startsWith("Replay:"));
        expect(replay.map(x => x.name)).toEqual(["Replay: the Vencord pin of subline_ref", "Replay: the Subline code of subline_ref", "Replay: this branch's code back for Decide"]);
        for (const x of replay) expect(String(x.if), x.name).toContain("env.JUDGE_SHAS != '' && env.SUBLINE_REF != ''");
        expect(names.indexOf("Replay: this branch's code back for Decide")).toBeLessThan(names.indexOf("Decide"));
        // The old code goes in only after every step that runs this branch's scripts before the judge (run 44949155141).
        for (const n of ["Compare", "Vencord's source at our pin (for the judge)", "Discord's current client code (for the judge)"]) expect(names.indexOf(n), n).toBeLessThan(names.indexOf("Replay: the Subline code of subline_ref"));
        expect(names.indexOf("Replay: this branch's code back for Decide")).toBeGreaterThan(names.indexOf("Judge each new commit (Claude Code, read-only)"));
        expect(String(step("Keep the record for the next run").if)).not.toContain("error");
        expect(byId("seen").if).toBe("env.JUDGE_SHAS == ''");
    });
});
