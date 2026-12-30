/**
 * A CANDIDATE UPSTREAM BROKE REPAIRS ITSELF (scripts/compatRepair.mjs and
 * compat-candidate.yml, 2026-12-31). On 2026-12-24 Vencord aaf5302 had its own
 * fix for the badge directory, so live 0.2.22's rewrite of it matched nothing
 * and the run went straight to a person. Here: that failure, then the worst
 * cases (several rewrites at once, the file gone, an API renamed), each from
 * the build's stop to a repair; and a person only after every repair failed.
 *
 * The workflow's own shell steps run here (extracted from the yml), with a
 * scratch dev repo and a stand-in for `gh`, so what is proven is what CI runs.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { applyPatch, decide, foreignFiles, mainAdaptation, patchVerdict, PIN_FILE, REPAIR_TRIES, repairPatch } from "../../scripts/compatRepair.mjs";
import { firstStart, realFailure } from "../../scripts/firstStartRun.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const yaml = createRequire(createRequire(join(ROOT, "installer", "package.json")).resolve("electron-builder"))("js-yaml") as { load: (s: string) => any };
const wf = yaml.load(readFileSync(join(ROOT, "ci", "public", "workflows", "compat-candidate.yml"), "utf8"));
const step = (job: string, name: string) => (wf.jobs[job].steps as any[]).find(s => s.id === name || s.name === name);

/* The live release's badge rewrite, and Vencord before and after upstream's own fix (6955774). */
const BADGES = "src/plugins/_api/badges/index.tsx";
const OLD_BADGES = "patches: [{\n    find: \"badge_directory_closed\",\n    match: /getBadges/,\n}]\n";
const NEW_BADGES = "patches: [{\n    find: '\"badge-directory-owned\"',\n    match: /getBadgesOf/g,\n}]\n";
const CHAT = "src/plugins/_api/chat.ts";
const GONE = "src/plugins/_core/gone.ts";
const FIXES = [
    { file: BADGES, what: "badges find", from: "    find: \"badge_directory_closed\",\n", to: "    find: 'location:\"BadgeDirectoryPanel\"',\n" },
    { file: CHAT, what: "chat find", from: "find: 'sticker'", to: "find: 'appLauncher'" },
    { file: GONE, what: "gone fix", from: "a", to: "b" }
];
const rewrites = (fixes: typeof FIXES) => [
    `export const UPSTREAM_PATCH_FIXES = ${JSON.stringify(fixes, null, 4)};`,
    "export function rewriteExactlyOnce(source, from, to, { file, what }) {",
    "    const seen = source.split(from).length - 1;",
    "    if (seen !== 1) throw new Error(`Cannot rewrite ${file}: expected exactly one ${what}, found ${seen}.`);",
    "    return source.replace(from, () => to);",
    "}",
    "export function fixUpstreamPatches(file, source) {",
    "    let out = source;",
    "    for (const fix of UPSTREAM_PATCH_FIXES) if (fix.file === file) out = rewriteExactlyOnce(out, fix.from, fix.to, { file, what: fix.what });",
    "    return out;",
    "}",
    ""
].join("\n");
const REWRITES = "installer/scripts/vencordRewrites.mjs";
const PIN = (commit: string) => JSON.stringify({ commit, version: "1.15.22" }, null, 2);
const LIVE_PIN = "d".repeat(40), NEW_PIN = "a".repeat(40);

const put = (dir: string, files: Record<string, string>) => { for (const [f, t] of Object.entries(files)) { mkdirSync(join(dir, f, ".."), { recursive: true }); writeFileSync(join(dir, f), t); } };
const git = (dir: string, ...a: string[]) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
};

/** A dev repo at the live release, every REPAIR_FILES path in it. */
function devRepo(fixes = FIXES) {
    const dir = mkdtempSync(join(tmpdir(), "compat-repair-"));
    git(dir, "init", "-q", "-b", "main");
    put(dir, {
        [PIN_FILE]: PIN(LIVE_PIN), [REWRITES]: rewrites(fixes), "src/plugin.ts": "live\n",
        "installer/scripts/vencordSource.mjs": "//\n", "installer/scripts/bootGuard.mjs": "//\n", "installer/scripts/buildMod.mjs": "//\n",
        "installer/scripts/buildWeb.mjs": "// packs with zip-local\n", "installer/packaging/branding/tab.tsx": "//\n"
    });
    git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "live");
    return { dir, base: git(dir, "rev-parse", "HEAD") };
}

/** What the build does with the rewrites: every fix on the new Vencord's files. Null when it is through, else why it stopped. */
async function build(dir: string, vencord: Record<string, string>): Promise<string | null> {
    const m = await import(`${pathToFileURL(join(dir, REWRITES)).href}?t=${Math.random()}`);
    for (const file of new Set<string>(m.UPSTREAM_PATCH_FIXES.map((f: any) => f.file))) {
        if (!(file in vencord)) return `Vencord's checkout has no ${file}; the layout has changed.`;
        try { m.fixUpstreamPatches(file, vencord[file]); } catch (e: any) { return e.message; }
    }
    return null;
}

/** Run one of the workflow's shell steps as GitHub does (bash -e), with its env, and read what it put out. */
function runStep(job: string, name: string, cwd: string, env: Record<string, string>) {
    const tmp = mkdtempSync(join(tmpdir(), "step-"));
    const out = join(tmp, "out"), bin = join(tmp, "bin"), calls = join(tmp, "gh.txt");
    writeFileSync(out, ""); writeFileSync(calls, ""); mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/bin/bash\necho "$*" >> "${calls}"\n`); chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(join(bin, "curl"), "#!/bin/bash\nexit 0\n"); chmodSync(join(bin, "curl"), 0o755);
    writeFileSync(join(tmp, "gates.json"), "[]");
    const r = spawnSync("bash", ["-e", "-c", step(job, name).run], {
        cwd, encoding: "utf8",
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME!, RUNNER_TEMP: tmp, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(tmp, "summary"), GITHUB_RUN_ID: "42", ...env }
    });
    const outputs = Object.fromEntries(readFileSync(out, "utf8").split("\n").filter(l => l.includes("=")).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    return { ...r, outputs, tmp, gh: readFileSync(calls, "utf8") };
}

/** compat-candidate.yml's own decision step on a refused or stopped run. */
const decision = (o: { ok?: boolean; kind?: string; why?: string; attempt?: number; nothing?: string }) =>
    runStep("candidate", "decide", ROOT, { OK: String(o.ok ?? false), KIND: o.kind ?? "pipeline", WHY: o.why ?? "", NOTHING: o.nothing ?? "", ATTEMPT: String(o.attempt ?? 1) }).outputs;

const WHY_1224 = "The mod did not build on the new Vencord: build:mod FAILED — Cannot rewrite src/plugins/_api/badges/index.tsx: expected exactly one BadgeAPI directory badges find, found 0.";

describe("2026-12-24: the rewrite's anchor is not in the new Vencord", () => {
    it("the build stops at found 0, and the run now goes to a repair, not to a person", async () => {
        const { dir } = devRepo([FIXES[0]!]);
        expect(await build(dir, { [BADGES]: OLD_BADGES })).toBeNull();
        expect(await build(dir, { [BADGES]: NEW_BADGES })).toMatch(/expected exactly one badges find, found 0/);
        expect(decision({ kind: "fix", why: WHY_1224 })).toEqual({ outcome: "retry", why: WHY_1224 });
    });

    it("each of the repairs that is refused leads to the next; a person hears of it only after the last", () => {
        for (let attempt = 1; attempt <= REPAIR_TRIES; attempt++) expect(decision({ kind: "fix", why: "w", attempt }).outcome).toBe("retry");
        const last = decision({ kind: "fix", why: "w", attempt: REPAIR_TRIES + 1 });
        expect(last.outcome).toBe("human");
        expect(last.why).toContain(`after ${REPAIR_TRIES} repairs`);
    });

    it("what is not the candidate's doing is never a verdict on it: a pipeline row with its cause, on any try", () => {
        for (const attempt of [1, 2, REPAIR_TRIES + 1]) {
            expect(decision({ why: "Claude's login was refused", attempt })).toEqual({ outcome: "pipeline", why: "Pipeline defect: Claude's login was refused" });
        }
        expect(decision({}).why).toContain("stopped without a reason");
        expect(decision({ ok: true }).outcome).toBe("passed");
        expect(decision({ ok: true, nothing: "not newer" }).outcome).toBe("nothing");
    });

    it("the refused run starts the next try with its refusal, on the same Vencord; a refusal it could not keep starts none", () => {
        const env = { KEPT: "success", ATTEMPT: "1", REASON: "vencord-urgent", DRY_RUN: "false", WANT_COMMIT: NEW_PIN, TAG: "main-aaaaaaa" };
        expect(runStep("candidate", "next", ROOT, env).gh.trim()).toBe(`workflow run compat-candidate.yml -f reason=vencord-urgent -f vencord_commit=${NEW_PIN} -f dry_run=false -f attempt=2 -f feedback_run=42`);
        // A run on "the newest tag" stays on the tag it resolved.
        expect(runStep("candidate", "next", ROOT, { ...env, WANT_COMMIT: "", TAG: "v1.15.23" }).gh).toContain("-f vencord_tag=v1.15.23 ");
        const lost = runStep("candidate", "next", ROOT, { ...env, KEPT: "failure" });
        expect(lost.status).not.toBe(0);
        expect(lost.gh).toBe("");
    });

    it("nobody is told of a refusal that is being repaired; the job that repairs runs only for one", () => {
        expect(step("candidate", "Tell the relay").if).toContain("(steps.decide.outputs.outcome != 'retry' || steps.next.outcome == 'failure')");
        expect(wf.jobs.repair.if).toBe("inputs.feedback_run != ''");
        expect(wf.jobs.candidate.needs).toBe("repair");
    });
});

describe("what the relay is told (the workflow's own step, its event read back)", () => {
    const tell = (over: Record<string, string>) => {
        const t = mkdtempSync(join(tmpdir(), "relay-"));
        // curl's stand-in keeps the event. The step writes event.json in its work tree: a scratch one with main's scripts.
        const work = join(t, "work"); cpSync(join(ROOT, "scripts"), join(work, "scripts"), { recursive: true });
        const r = runStep("candidate", "Tell the relay", work, {
            WATCH_REPORT_SECRET: "s", RELAY_FIX_URL: "http://127.0.0.1:9", REASON: "vencord-urgent", OUTCOME: "human", WHY: "found 0", CAPPED: "", REPAIRED: "", CAND_ID: "", V: "",
            BASE_VERSION: "0.2.22", RELEASE: "", BRANCH: "", FROM: "1.15.22", FROM_COMMIT: LIVE_PIN, TO: "1.15.23", TO_ID: "1.15.23-aaaaaaa", LABEL: "1.15.23 at main aaaaaaa", TO_COMMIT: NEW_PIN, FAILED_AT: "patches",
            GITHUB_REPOSITORY: "subline-page/subline-ci", GITHUB_SERVER_URL: "https://github.com", ...over
        });
        const f = join(work, "event.json");
        return { r, event: existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null };
    };
    it("the repairs used up: track compat (a mail), with the exact cause", () => {
        const { event } = tell({});
        expect(event).toMatchObject({ kind: "human", track: "compat", id: "compat-failed-0.2.22-v1.15.23-aaaaaaa-patches" });
        expect(event.reason).toContain("found 0");
    });
    it("a pipeline defect: track pipeline (a row, no mail) under another id; when Discord does not start for users it mails", () => {
        expect(tell({ OUTCOME: "pipeline" }).event).toMatchObject({ kind: "human", track: "pipeline", id: "compat-pipeline-0.2.22-v1.15.23-aaaaaaa-patches" });
        expect(tell({ OUTCOME: "pipeline", REASON: "boot-fail" }).event).toMatchObject({ track: "compat" });
    });
    it("passed after a repair: the candidate, which says how its rewrites were repaired", () => {
        const { event } = tell({ OUTCOME: "passed", REPAIRED: "by Claude, repair 1", CAND_ID: "live-0.2.23-42", V: "0.2.23", RELEASE: "e".repeat(40), BRANCH: "compat/live-0.2.23" });
        expect(event).toMatchObject({ kind: "candidate", track: "compat", id: "live-0.2.23-42", version: "0.2.23" });
        expect(event.reason).toContain("by Claude, repair 1");
    });
});

/** Refused run -> kept refusal -> brief -> a repair in Claude's place -> applied to a fresh live tree -> built. */
async function repairRound(fixes: typeof FIXES, vencord: Record<string, string>, repair: (dir: string) => void) {
    const { dir, base } = devRepo(fixes);
    const why = await build(dir, vencord);
    expect(why).not.toBeNull();
    const T = mkdtempSync(join(tmpdir(), "round-"));
    writeFileSync(join(T, "context.json"), JSON.stringify({ base, baseVersion: "0.2.22", from: "1.15.22", fromCommit: LIVE_PIN, to: "1.15.23", label: "1.15.23 at main aaaaaaa", commit: NEW_PIN }));
    writeFileSync(join(T, "build.log"), `3e/6 Fixing\n${why}\n`);
    put(join(T, "new"), vencord);
    const cli = (...a: string[]) => { const r = spawnSync(process.execPath, [join(ROOT, "scripts", "compatRepair.mjs"), ...a], { encoding: "utf8" }); expect(r.status, r.stderr + r.stdout).toBe(0); return r.stdout; };
    cli("refusal", "--out", join(T, "refusal"), "--why", why!, "--context", join(T, "context.json"), "--log", join(T, "build.log"));
    cli("brief", "--context", join(T, "refusal", "context.json"), "--refusal", join(T, "refusal", "refusal.md"), "--rewrites", join(dir, REWRITES), "--main-rewrites", join(dir, REWRITES),
        "--vencord", join(T, "new"), "--trusted", "/t", "--bundles", "/b", "--attempt", "2", "--out", join(T, "brief.md"));
    const brief = readFileSync(join(T, "brief.md"), "utf8");
    expect(brief).toContain(why!);
    repair(dir);
    const patch = repairPatch(dir, base);
    // The checks' job: a fresh tree of the live release, only the patch taken over.
    const fresh = join(T, "fresh");
    git(dir, "worktree", "add", "-q", "--detach", fresh, base);
    applyPatch(fresh, patch);
    return { brief, after: await build(fresh, vencord), fresh, patch, base };
}

describe("worst cases, from the build's stop to a build that is through", () => {
    it("several rewrites break at once: the brief names each one, and one repair settles them all", async () => {
        const vencord = { [BADGES]: NEW_BADGES, [CHAT]: "find: 'renamed'" };
        const r = await repairRound(FIXES, vencord, dir => writeFileSync(join(dir, REWRITES), rewrites([{ ...FIXES[1]!, from: "find: 'renamed'" }])));
        for (const f of FIXES) expect(r.brief).toMatch(new RegExp(`- ${f.file.replace(/[/.]/g, "\\$&")}: ${f.what}: .*(build stops)`));
        expect(r.after).toBeNull();
    });

    it("upstream deleted the file a rewrite is for", async () => {
        const r = await repairRound([FIXES[2]!], {}, dir => writeFileSync(join(dir, REWRITES), rewrites([])));
        expect(r.brief).toContain("the file is gone from the new Vencord");
        expect(r.after).toBeNull();
    });

    it("upstream renamed an API Subline uses: Vencord's file is rewritten to keep the old name; Subline's own code cannot be touched", async () => {
        const API = "src/api/Notices.tsx";
        const shim = { file: API, what: "the old name of closeNotice", from: "export function closeNotice() {", to: "export { closeNotice as popNotice };\nexport function closeNotice() {" };
        const r = await repairRound([FIXES[0]!], { [BADGES]: NEW_BADGES, [API]: "export function closeNotice() {}\n" }, dir => {
            writeFileSync(join(dir, REWRITES), rewrites([shim]));
            writeFileSync(join(dir, "src/plugin.ts"), "changed by a repair\n");
        });
        expect(r.after).toBeNull();
        expect(readFileSync(join(r.fresh, "src/plugin.ts"), "utf8")).toBe("live\n");
        expect(r.patch).not.toContain("src/plugin.ts");
        expect(foreignFiles([PIN_FILE, REWRITES, "src/userplugins/vcTranslate/index.tsx", "installer/src/main.ts", "installer/scripts/webManifest.mjs"]))
            .toEqual(["src/userplugins/vcTranslate/index.tsx", "installer/src/main.ts", "installer/scripts/webManifest.mjs"]);
    });
});

describe("the job that repairs hands over only a repair", () => {
    const env = (base: string, over = {}) => ({ TRUSTED: ROOT, BRIEF: "success", AGENT: "success", PIPE_WHY: "", EXECUTION_FILE: "", ATTEMPT: "2", BASE: base, ...over });
    const run = (change: (dir: string) => void, over = {}) => {
        const { dir, base } = devRepo();
        change(dir);
        return runStep("repair", "result", dir, env(base, over)).outputs;
    };
    it("a changed rewrite goes on to the checks, also when Claude's turns ran out", () => {
        const edit = (dir: string) => writeFileSync(join(dir, REWRITES), rewrites([]));
        expect(run(edit)).toEqual({ go: "true" });
        expect(run(edit, { AGENT: "failure" }).go).toBe("true");
    });
    it("nothing changed: a try that failed, so the next one is due", () => {
        expect(run(() => { })).toMatchObject({ kind: "fix" });
        expect(run(dir => writeFileSync(join(dir, "src/plugin.ts"), "x"))).toMatchObject({ kind: "fix" });
    });
    it("no brief: a defect of the track, with its cause", () => {
        expect(run(() => { }, { BRIEF: "failure", PIPE_WHY: "The refusal of run 7 could not be read." })).toEqual({ kind: "pipeline", why: "The refusal of run 7 could not be read." });
        expect(run(() => { }, { BRIEF: "skipped" }).kind).toBe("pipeline");
    });
    it("Claude's refused login is no try", () => {
        const f = join(mkdtempSync(join(tmpdir(), "exec-")), "e.json");
        writeFileSync(f, JSON.stringify([{ type: "result", subtype: "success", is_error: true, num_turns: 1, result: "Failed to authenticate. API Error: 401 Invalid bearer token" }]));
        expect(run(() => { }, { AGENT: "failure", EXECUTION_FILE: f }).kind).toBe("pipeline");
    });
    it("a repair for another live release or another Vencord is not applied", () => {
        const env = { GO: "true", KIND: "", WHY: "", FOR_BASE: "b", FOR_COMMIT: "c", BASE: "b", COMMIT: "c" };
        expect(runStep("candidate", "repair", ROOT, env).status).toBe(0);
        const moved = runStep("candidate", "repair", ROOT, { ...env, BASE: "newer" });
        expect(moved.status).not.toBe(0);
        expect(moved.outputs).not.toHaveProperty("kind");
    });
});

describe("main's own rewrites for the same Vencord come before a model", () => {
    function withMain() {
        const { dir, base } = devRepo();
        writeFileSync(join(dir, "src/plugin.ts"), "a feature on main\n"); git(dir, "commit", "-qam", "feature");
        writeFileSync(join(dir, REWRITES), rewrites([FIXES[1]!])); writeFileSync(join(dir, PIN_FILE), PIN(NEW_PIN)); writeFileSync(join(dir, "src/plugin.ts"), "more\n");
        git(dir, "commit", "-qam", "Vencord 1.15.23");
        git(dir, "checkout", "-q", "-b", "candidate", base);
        return { dir, base };
    }
    it("the rewrites of the commit that moved main's pin there, and nothing else of main", async () => {
        const { dir, base } = withMain();
        applyPatch(dir, mainAdaptation(dir, "main", NEW_PIN));
        expect(await build(dir, { [CHAT]: "find: 'sticker'", [BADGES]: NEW_BADGES })).toBeNull();
        expect(readFileSync(join(dir, "src/plugin.ts"), "utf8")).toBe("live\n");
        expect(git(dir, "diff", "--name-only", base)).toBe(REWRITES);
    });
    it("main on another Vencord has nothing to give", () => {
        expect(mainAdaptation(withMain().dir, "main", "c".repeat(40))).toBe("");
    });
});

describe("patches that fail", () => {
    const rep = (...rows: Array<[string, boolean]>) => ({ rows: rows.map(([find, ok]) => ({ plugin: "P", find, ok, active: true, why: ok ? "" : "0 modules" })) });
    it("one the new Vencord broke is the repair's; one Discord broke for the live release too is not", () => {
        const base = { stable: rep(["a", true], ["b", false]), canary: rep(["a", true]) };
        const head = { stable: rep(["a", false], ["b", false]), canary: rep(["a", false]) };
        const v = patchVerdict(base, head);
        expect(v.own.map(r => `${r.channel} ${r.find}`)).toEqual(["stable a", "canary a"]);
        expect(v.shared.map(r => `${r.channel} ${r.find}`)).toEqual(["stable b"]);
        // A patch the new Vencord adds and that does not work is the repair's too.
        expect(patchVerdict(base, { stable: rep(["new", false]) }).own).toHaveLength(1);
    });
});

describe("the first start after a real Discord update (firstStartRun.mjs)", () => {
    const CASES = ["cold", "running", "tray", "killed"];
    const verdict = (over: Record<string, any> = {}) => {
        const all = Object.fromEntries(CASES.map(c => [c, "PASS"]));
        return { channel: "stable", oses: ["mac", "win"], built: true, cases: CASES, pass: false, mac: "PASS", win: "PASS", macGuard: "PASS", winGuard: "PASS", macReading: { result: "PASS" }, winReading: { result: "PASS" }, ...over, macCases: { ...all, ...over.macCases }, winCases: { ...all, ...over.winCases } };
    };
    const starved = { name: "mac cold", conclusion: "cancelled", runner_id: 0, steps: [] };
    function io(o: { gates: boolean[]; verdict?: any; jobs?: any[]; stuck?: boolean }) {
        let t = 0, attempt = 1;
        const did: string[] = [];
        return {
            did, gate: () => { const ok = o.gates.length > 1 ? o.gates.shift()! : o.gates[0]!; return { ok, line: ok ? "PASS" : "STOP" }; },
            start: () => did.push("start"), rerun: () => { did.push("rerun"); attempt++; },
            find: () => ({ id: 1, status: o.stuck ? "queued" : "completed", attempt }), run: () => ({ id: 1, status: "completed", attempt }),
            jobs: () => o.jobs ?? [], verdict: () => o.verdict ?? null, sleep: async (ms: number) => { t += ms; }, now: () => t
        };
    }
    it("a passing run for this code counts: none is started", async () => {
        const x = io({ gates: [true] });
        expect((await firstStart(x)).code).toBe(0);
        expect(x.did).toEqual([]);
    });
    it("a case that failed refuses the repair, with the verdict for the next try", async () => {
        const v = verdict({ mac: "FAIL", macCases: { running: "FAIL" } });
        expect(await firstStart(io({ gates: [false], verdict: v }))).toMatchObject({ code: 1, verdict: v });
    });
    it("a case without a runner gets one; then the pass counts", async () => {
        const x = io({ gates: [false, false, true], verdict: verdict({ mac: "MISSING", macGuard: "MISSING", macCases: { cold: "MISSING" } }), jobs: [starved] });
        expect((await firstStart(x)).code).toBe(0);
        expect(x.did).toEqual(["start", "rerun"]);
    });
    it("no verdict, a run that never ends, GitHub down, no update to test: could not tell, never a refusal and never a pass", async () => {
        expect((await firstStart(io({ gates: [false] }))).code).toBe(2);
        expect((await firstStart(io({ gates: [false], stuck: true }))).code).toBe(2);
        expect((await firstStart({ ...io({ gates: [false] }), start: () => { throw new Error("HTTP 502"); } }))).toMatchObject({ code: 2, why: expect.stringContaining("HTTP 502") });
        expect(realFailure(verdict({ win: "NO-UPDATE", winCases: { cold: "NO-UPDATE" } }))).toBe(false);
        expect(realFailure(verdict({ winGuard: "FAIL" }))).toBe(true);
    });
});

/** The real thing, where git has the live tag and this machine's Vencord checkout is on a Vencord with upstream's fix. */
const VENCORD = join(ROOT, "installer", "build", "vencord");
const show = (repo: string, ref: string) => { const r = spawnSync("git", ["-C", repo, "show", ref], { encoding: "utf8", maxBuffer: 1 << 26 }); return r.status === 0 ? r.stdout : null; };
const liveRewrites = show(ROOT, `v0.2.22:${REWRITES}`);
const upstreamBadges = existsSync(join(VENCORD, ".git")) ? show(VENCORD, `HEAD:${BADGES}`) : null;
describe.runIf(liveRewrites && upstreamBadges?.includes("badge-directory-owned"))("the real 2026-12-24 code: live 0.2.22 on Vencord 1.15.23", () => {
    it("live stops at found 0; main's rewrites are through", async () => {
        const dir = mkdtempSync(join(tmpdir(), "real-"));
        writeFileSync(join(dir, "live.mjs"), liveRewrites!);
        const live = await import(pathToFileURL(join(dir, "live.mjs")).href);
        expect(() => live.fixUpstreamPatches(BADGES, upstreamBadges)).toThrow(/BadgeAPI directory badges find .*found 0/);
        const main = await import(pathToFileURL(join(ROOT, REWRITES)).href);
        expect(() => main.fixUpstreamPatches(BADGES, upstreamBadges)).not.toThrow();
        expect(decide({ ok: false, kind: "fix", why: "found 0" }).outcome).toBe("retry");
    });
});
