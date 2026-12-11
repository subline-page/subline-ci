/**
 * The site autodeploy (.github/workflows/site-autodeploy.yml) and what it
 * runs: scripts/siteAutodeploy.mjs (what a page branch may change, what a
 * deploy may change), scripts/siteMirror.sh (the manual publish copy) and
 * scripts/indexnow.mjs.
 *
 * subline.page serves the download links for the apps, so worst cases first:
 * a branch that touches anything but pages and notes is refused whole, and a
 * deploy that would change the home page fails. Git checks run on real
 * throwaway repositories; nothing is pushed and nothing goes to the network.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
    DeployHeld, MAX_FILE_BYTES, branchMayTouch, checkBranch, deployPages, mainOutsiders, parseRawDiff, privacyHeld, pubOutsiders
} from "../../scripts/siteAutodeploy.mjs";
import { ENDPOINT, INDEXNOW_KEY, KEY_FILE, payload, ping, run as indexNowRun, statusMeaning, urlsFor, waitLive } from "../../scripts/indexnow.mjs";
import { GENERATED_MARK } from "../../scripts/sitePages.mjs";
import { shCode } from "./scriptCode";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "siteAutodeploy.mjs");
const WORKFLOW = readFileSync(join(ROOT, ".github", "workflows", "site-autodeploy.yml"), "utf8");
/** The workflow without its comment lines: a step named in a comment does not count. */
const STEPS = WORKFLOW.split("\n").filter(l => !/^\s*#/.test(l)).join("\n");

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });

/** A repo with one commit on main, and a branch made by `change`. Returns the diff the workflow feeds the script, and the tip. */
function branchDiff(change: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), "subline-branch-"));
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, "design", "site", "pages"), { recursive: true });
    writeFileSync(join(dir, "design", "site", "pages", "old-page.md"), "old\n");
    writeFileSync(join(dir, "README.md"), "r\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "main");
    git(dir, "checkout", "-q", "-b", "claude/pages-x");
    change(dir);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "--allow-empty", "-m", "branch");
    const tip = git(dir, "rev-parse", "HEAD").trim();
    const raw = execFileSync("git", ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "main", tip], { cwd: dir });
    const r = spawnSync(process.execPath, [SCRIPT, "--branch-changes", tip], { cwd: dir, input: raw, encoding: "utf8" });
    return { dir, tip, raw: raw.toString("utf8"), status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("what a page branch may change (--branch-changes)", () => {
    it("refuses the whole branch when any path is outside the pages and growth/, naming it", () => {
        for (const path of [
            ".github/workflows/site-autodeploy.yml", "scripts/buildSite.mjs", "site/index.html", "site/new-page/index.html",
            "design/site/hero/index.html", "design/site/pages/sub/x.md", "design/site/pages/x.html", "design/site/pages/Bad.md",
            "design/site/pages/privacy.md", "growthx/a.md", "installer/package.json", "package.json",
            "growth/AGENT.md", "growth/stores/chrome.md", "growth/stores/new.md", "growth/agent.md", "growth/other.md"
        ]) expect(branchMayTouch(path), path).toBe(false);
        // On a real branch: one bad path among good ones refuses everything, and each bad path is named.
        const one = branchDiff(dir => {
            writeFileSync(join(dir, "design", "site", "pages", "new-page.md"), "fine\n");
            mkdirSync(join(dir, "site"), { recursive: true });
            writeFileSync(join(dir, "site", "index.html"), "x\n");
        });
        expect(one.status).toBe(2);
        expect(one.stderr).toContain("site/index.html: only design/site/pages/<page>.md, growth/log.md, growth/backlog.md and growth/notes/ may change");
        expect(one.stdout).toBe("");
        const many = branchDiff(dir => {
            for (const path of [".github/workflows/site-autodeploy.yml", "scripts/buildSite.mjs", "README.md"]) {
                mkdirSync(dirname(join(dir, path)), { recursive: true });
                writeFileSync(join(dir, path), "changed\n");
            }
        });
        expect(many.status).toBe(2);
        for (const path of [".github/workflows/site-autodeploy.yml", "scripts/buildSite.mjs", "README.md"]) expect(many.stderr, path).toContain(`${path}: only`);
    });

    it("refuses a branch that rewrites the agent's own rules or the store copy, so those change only through the owner", () => {
        for (const [path, text] of [["growth/AGENT.md", "11. Push to main when you like.\n"], ["growth/stores/chrome.md", "the new listing\n"]] as const) {
            const r = branchDiff(dir => {
                writeFileSync(join(dir, "design", "site", "pages", "new-page.md"), "fine\n");
                mkdirSync(dirname(join(dir, path)), { recursive: true });
                writeFileSync(join(dir, path), text);
                mkdirSync(join(dir, "growth", "notes"), { recursive: true });
                writeFileSync(join(dir, "growth", "log.md"), "log\n");
            });
            expect(r.status, path).toBe(2);
            expect(r.stderr, path).toContain(`${path}: only design/site/pages/<page>.md, growth/log.md, growth/backlog.md and growth/notes/ may change (growth/AGENT.md and growth/stores/ change only through the owner)`);
            expect(r.stdout, path).toBe("");
        }
        // Deleting them is refused the same way.
        expect(checkBranch([{ status: "D", oldMode: "100644", newMode: "000000", path: "growth/AGENT.md" }]).ok).toBe(false);
    });

    it("refuses links, executables and files over 1 MB, even where pages may go", () => {
        const link = branchDiff(dir => symlinkSync("/etc/passwd", join(dir, "design", "site", "pages", "evil.md")));
        expect(link.status).toBe(2);
        expect(link.stderr).toContain("design/site/pages/evil.md: must be a plain file (mode 120000");
        const exe = branchDiff(dir => { mkdirSync(join(dir, "growth", "notes"), { recursive: true }); writeFileSync(join(dir, "growth", "notes", "run.sh"), "echo\n"); chmodSync(join(dir, "growth", "notes", "run.sh"), 0o755); });
        expect(exe.status).toBe(2);
        expect(exe.stderr).toContain("growth/notes/run.sh: must be a plain file (mode 100755");
        const big = branchDiff(dir => { mkdirSync(join(dir, "growth")); writeFileSync(join(dir, "growth", "log.md"), "x".repeat(MAX_FILE_BYTES + 1)); });
        expect(big.status).toBe(2);
        expect(big.stderr).toContain(`growth/log.md: ${MAX_FILE_BYTES + 1} bytes; at most ${MAX_FILE_BYTES}`);
    });

    it("refuses a branch that changes nothing", () => {
        const r = branchDiff(() => {});
        expect(r.status).toBe(2);
        expect(r.stderr).toContain("the branch changes nothing");
    });

    it("passes pages and notes, with deletes, one line per change", () => {
        const r = branchDiff(dir => {
            writeFileSync(join(dir, "design", "site", "pages", "korean-chat.md"), "page\n");
            git(dir, "rm", "-q", "design/site/pages/old-page.md");
            mkdirSync(join(dir, "growth", "notes"), { recursive: true });
            writeFileSync(join(dir, "growth", "notes", "2026-11-02.md"), "note\n");
        });
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(r.stdout.trim().split("\n").sort()).toEqual([
            "A\tdesign/site/pages/korean-chat.md", "A\tgrowth/notes/2026-11-02.md", "D\tdesign/site/pages/old-page.md"
        ]);
    });

    it("needs the branch's commit id, and refuses git output it does not recognise", () => {
        const r = branchDiff(dir => writeFileSync(join(dir, "design", "site", "pages", "a.md"), "x\n"));
        const noTip = spawnSync(process.execPath, [SCRIPT, "--branch-changes"], { cwd: r.dir, input: r.raw, encoding: "utf8" });
        expect(noTip.status).toBe(1);
        const junk = spawnSync(process.execPath, [SCRIPT, "--branch-changes", r.tip], { input: "garbage\0path\0", encoding: "utf8" });
        expect(junk.status).toBe(2);
        expect(junk.stderr).toContain("unexpected git diff output");
        expect(() => parseRawDiff(":100644 100644 abc def M\0x\0")).toThrow();
    });

    it("never lets a dot path or a hidden file into growth/", () => {
        for (const p of ["growth/../site/index.html", "growth/./a", "growth/.hidden", "growth/a/../../x", "growth/", "growth",
            "growth/notes/../AGENT.md", "growth/notes/./a", "growth/notes/.hidden", "growth/notes/", "growth/notes", "growth/log.md/x", "growth/LOG.md"]) expect(branchMayTouch(p), p).toBe(false);
        for (const p of ["growth/log.md", "growth/backlog.md", "growth/notes/a.md", "growth/notes/2026-11/notes_1.json", "design/site/pages/a-b-1.md"]) expect(branchMayTouch(p), p).toBe(true);
    });

    it("refuses renames and type changes it was not told about", () => {
        const r = checkBranch([{ status: "T", oldMode: "100644", newMode: "120000", path: "design/site/pages/a.md" }]);
        expect(r.ok).toBe(false);
        expect(r.problems[0]).toContain("change type T is not allowed");
    });
});

describe("what a page commit on main may change (--guard-main)", () => {
    it("allows a page's source, its built folder, the sitemap and notes, and nothing else", () => {
        expect(mainOutsiders(["design/site/pages/a.md", "site/a/index.html", "site/sitemap.xml", "growth/log.md", "growth/notes/n.md"])).toEqual([]);
        expect(mainOutsiders(["growth/AGENT.md", "growth/stores/chrome.md"])).toEqual(["growth/AGENT.md", "growth/stores/chrome.md"]);
        // A built folder whose source did not change in the same commit is not allowed.
        expect(mainOutsiders(["design/site/pages/a.md", "site/b/index.html"])).toEqual(["site/b/index.html"]);
        expect(mainOutsiders(["site/index.html", "site/privacy/index.html", "installer/src/renderer/design.css", "site/a/other.js", "design/site/pages/a.md", "site/a/index.html"]))
            .toEqual(["site/index.html", "site/privacy/index.html", "installer/src/renderer/design.css", "site/a/other.js"]);
    });

    it("runs as a command on git's NUL-separated list", () => {
        const ok = spawnSync(process.execPath, [SCRIPT, "--guard-main"], { input: "design/site/pages/a.md\0site/a/index.html\0", encoding: "utf8" });
        expect(ok.status).toBe(0);
        const bad = spawnSync(process.execPath, [SCRIPT, "--guard-main"], { input: "site/index.html\0", encoding: "utf8" });
        expect(bad.status).toBe(3);
        expect(bad.stderr).toContain("outside the pages: site/index.html");
    });
});

describe("the deploy of the pages onto gh-pages (--deploy-pages, --guard-pub)", () => {
    /** A fake built site and a fake gh-pages checkout (a real git repo, one commit). */
    function setup() {
        const root = mkdtempSync(join(tmpdir(), "subline-deploy-"));
        const site = join(root, "site");
        const pub = join(root, "pub");
        mkdirSync(join(root, "design", "site", "pages"), { recursive: true });
        writeFileSync(join(root, "design", "site", "pages", "new-one.md"), "x");
        mkdirSync(join(site, "new-one"), { recursive: true });
        writeFileSync(join(site, "new-one", "index.html"), `${GENERATED_MARK}new-one.md -->NEW`);
        writeFileSync(join(site, "index.html"), "UNRELEASED HOME");
        mkdirSync(join(site, "privacy"), { recursive: true });
        writeFileSync(join(site, "privacy", "index.html"), "PRIVACY");
        writeFileSync(join(site, "sitemap.xml"), "SITEMAP");
        writeFileSync(join(site, KEY_FILE), INDEXNOW_KEY + "\n");
        mkdirSync(join(pub, "gone-one"), { recursive: true });
        mkdirSync(join(pub, "privacy"), { recursive: true });
        writeFileSync(join(pub, "gone-one", "index.html"), `${GENERATED_MARK}gone-one.md -->OLD`);
        writeFileSync(join(pub, "privacy", "index.html"), "PRIVACY");
        writeFileSync(join(pub, "index.html"), "LIVE HOME");
        writeFileSync(join(pub, "CNAME"), "subline.page\n");
        writeFileSync(join(pub, ".nojekyll"), "");
        git(pub, "init", "-q", "-b", "gh-pages");
        git(pub, "add", "-A");
        git(pub, "commit", "-q", "-m", "live");
        return { root, site, pub };
    }

    it("copies only the generated pages, the sitemap and the key file, removes a page whose source is gone, and leaves the home page alone", () => {
        const { root, site, pub } = setup();
        const r = deployPages(root, site, pub);
        expect(r).toEqual({ copied: ["new-one"], removed: ["gone-one"] });
        expect(readFileSync(join(pub, "index.html"), "utf8")).toBe("LIVE HOME");
        expect(readFileSync(join(pub, "privacy", "index.html"), "utf8")).toBe("PRIVACY");
        expect(readFileSync(join(pub, "new-one", "index.html"), "utf8")).toContain("NEW");
        expect(existsSync(join(pub, "gone-one"))).toBe(false);
        expect(readFileSync(join(pub, "sitemap.xml"), "utf8")).toBe("SITEMAP");
        expect(readFileSync(join(pub, KEY_FILE), "utf8")).toBe(INDEXNOW_KEY + "\n");
        expect(readFileSync(join(pub, "CNAME"), "utf8")).toBe("subline.page\n");
        expect(existsSync(join(pub, ".nojekyll"))).toBe(true);
    });

    it("holds the whole deploy while the live privacy page is not main's, before changing anything", () => {
        // Main's privacy page says every page pings; the live one may still
        // say only the home page does. No pinging page goes live before it.
        for (const live of ["OLD PRIVACY", null, "PRIVACY\n"] as const) {
            const { root, site, pub } = setup();
            if (live === null) execFileSync("rm", ["-r", join(pub, "privacy")]);
            else writeFileSync(join(pub, "privacy", "index.html"), live);
            expect(privacyHeld(site, pub), String(live)).toMatch(/^the live privacy page (differs from main's|is missing).*Run scripts\/publish-site\.sh once/);
            expect(() => deployPages(root, site, pub), String(live)).toThrow(DeployHeld);
            expect(existsSync(join(pub, "new-one")), String(live)).toBe(false);
            expect(existsSync(join(pub, "sitemap.xml")), String(live)).toBe(false);
            expect(existsSync(join(pub, "gone-one")), String(live)).toBe(true);
        }
        const { site, pub } = setup();
        expect(privacyHeld(site, pub)).toBeNull();
        execFileSync("rm", ["-r", join(site, "privacy")]);
        expect(() => privacyHeld(site, pub)).toThrow(/privacy[/\\]index\.html is missing; run node scripts\/buildSite\.mjs/);
    });

    it("says why on the command line, with its own exit code, so the workflow fails the job without deploying", () => {
        const { site, pub } = setup();
        writeFileSync(join(pub, "privacy", "index.html"), "OLD PRIVACY");
        const r = spawnSync(process.execPath, [SCRIPT, "--deploy-pages", site, pub], { encoding: "utf8" });
        expect(r.status).toBe(4);
        expect(r.stdout).toContain("::error title=Pages not deployed::the live privacy page differs from main's");
        expect(existsSync(join(pub, "sitemap.xml"))).toBe(false);
    });

    it("refuses to deploy when a page was not built, before changing anything", () => {
        const { root, site, pub } = setup();
        writeFileSync(join(root, "design", "site", "pages", "unbuilt.md"), "x");
        expect(() => deployPages(root, site, pub)).toThrow(/unbuilt[/\\]index\.html is missing or not a generated page/);
    });

    it("passes the deploy's own changes, and fails on the home page or any hand-written page", () => {
        const { root, site, pub } = setup();
        deployPages(root, site, pub);
        git(pub, "add", "-A");
        const changed = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { cwd: pub });
        // The guard reads the page sources from the repo it runs in: the real one has
        // none named new-one, so the pure function is checked with this setup's sources.
        expect(pubOutsiders(changed.toString().split("\0").filter(Boolean), s => s === "new-one" || s === "gone-one")).toEqual([]);
        writeFileSync(join(pub, "index.html"), "CHANGED HOME");
        writeFileSync(join(pub, "privacy", "index.html"), "CHANGED");
        git(pub, "add", "-A");
        const all = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { cwd: pub });
        const r = spawnSync(process.execPath, [SCRIPT, "--guard-pub", pub], { input: all, encoding: "utf8" });
        expect(r.status).toBe(3);
        expect(r.stderr).toContain("(this includes the home page and its download links)");
        expect(r.stderr).toContain("privacy/index.html");
    });

    it("lets the deploy remove only pages that carried the build mark (checked against the live copy)", () => {
        const { pub } = setup();
        git(pub, "rm", "-q", "-r", "privacy", "gone-one");
        const removed = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { cwd: pub });
        const r = spawnSync(process.execPath, [SCRIPT, "--guard-pub", pub], { input: removed, encoding: "utf8" });
        expect(r.status).toBe(3);
        expect(r.stderr).toContain("privacy/index.html");
        expect(r.stderr).not.toContain("gone-one");
    });

    it("never accepts a reserved or odd folder as a page", () => {
        expect(pubOutsiders(["privacy/index.html", "translate-discord-messages/index.html", "buy/index.html", "a/b/index.html", ".git/index.html", "x/index.htm"], () => true))
            .toEqual(["privacy/index.html", "translate-discord-messages/index.html", "buy/index.html", "a/b/index.html", ".git/index.html", "x/index.htm"]);
        expect(pubOutsiders(["sitemap.xml", KEY_FILE, "favicon.ico", "CNAME"], () => true)).toEqual(["favicon.ico", "CNAME"]);
    });
});

describe("the workflow (.github/workflows/site-autodeploy.yml)", () => {
    const on = WORKFLOW.slice(WORKFLOW.indexOf("\non:"), WORKFLOW.indexOf("\npermissions:"));

    it("has each step once, in order, each run block ending where the next step starts", () => {
        const names = [...WORKFLOW.matchAll(/^ {6}- name: (.+)$/gm)].map(m => m[1]);
        expect(names).toEqual([
            "Check out main", "Set up Node", "Check that main is built", "List the page branches", "Install the site tests",
            "Merge each branch's pages onto main", "Push main", "Deploy the pages to subline.page", "Remove the deploy key",
            "Tell search engines (IndexNow)", "Delete the merged branches", "Tell the relay about a refused branch, a held deploy or an unbuilt main"
        ]);
        // Every line under steps: is indented at least 6 spaces, or blank.
        const body = WORKFLOW.slice(WORKFLOW.indexOf("    steps:\n") + "    steps:\n".length);
        for (const line of body.split("\n")) if (line.trim() !== "") expect(line, line).toMatch(/^ {6}/);
    });

    it("runs only on its schedule (3 times a day, odd minutes) and by hand, so a pushed branch never runs its own copy", () => {
        expect(on).toBe('\non:\n  schedule:\n    # Odd minutes, away from the top of the hour when GitHub delays schedules.\n    - cron: "37 1 * * *"\n  workflow_dispatch:\n');
        expect(STEPS).not.toMatch(/^\s*(push|pull_request|pull_request_target|workflow_run|repository_dispatch):/m);
        expect(WORKFLOW).toContain("ref: main");
    });

    it("pins every action to a full commit id, keeps no credentials, and asks only contents: write", () => {
        const uses = [...WORKFLOW.matchAll(/uses: (\S+)/g)].map(m => m[1]!);
        expect(uses.length).toBeGreaterThan(0);
        for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}$/);
        expect(WORKFLOW).toContain("persist-credentials: false");
        expect(WORKFLOW).toMatch(/permissions:\n {2}contents: write\n\n/);
    });

    it("reaches the deploy key only through env, in one step, and removes it whatever happens", () => {
        expect(WORKFLOW.match(/secrets\.SITE_DEPLOY_KEY/g)).toHaveLength(1);
        expect(WORKFLOW).toContain("SITE_DEPLOY_KEY: ${{ secrets.SITE_DEPLOY_KEY }}");
        expect(WORKFLOW).not.toMatch(/run:[^\n]*\$\{\{\s*secrets/);
        expect(WORKFLOW).toContain("( umask 077; printf '%s\\n' \"$SITE_DEPLOY_KEY\" > \"$key\" )");
        expect(WORKFLOW).toMatch(/- name: Remove the deploy key\n {8}if: always\(\)\n {8}run: rm -f "\$RUNNER_TEMP\/site-deploy-key"/);
        // GitHub's real host key, never ssh-keyscan.
        expect(WORKFLOW).toContain("github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl");
        expect(WORKFLOW).toContain("StrictHostKeyChecking=yes");
        expect(WORKFLOW).not.toContain("ssh-keyscan");
    });

    it("reads only claude/pages-* and growth/* branches, checks each name before the shell uses it, and copies files as data", () => {
        expect(WORKFLOW).toContain("git for-each-ref --format='%(refname:lstrip=3)' refs/remotes/origin/claude/ refs/remotes/origin/growth/");
        expect(WORKFLOW).toContain("grep -Eq '^(claude/pages-|growth/)[A-Za-z0-9._/-]{1,100}$'");
        expect(WORKFLOW).toContain('git diff --raw -z --no-renames --no-abbrev "$base" "$tip" | node scripts/siteAutodeploy.mjs --branch-changes "$tip"');
        expect(WORKFLOW).toContain('git show "$tip:$path" > "$path"');
        // Nothing from the branch is checked out, merged or run.
        expect(STEPS).not.toMatch(/git (checkout|merge|switch|cherry-pick|rebase)(?!-)\b[^\n]*\$tip/);
        expect(STEPS).not.toMatch(/git (merge|cherry-pick|rebase) /);
    });

    it("a main that is not built merges and deploys nothing, and is mailed once (the run stays green)", () => {
        for (const name of ["List the page branches", "Install the site tests", "Merge each branch's pages onto main", "Push main", "Deploy the pages to subline.page", "Delete the merged branches"]) {
            const s = STEPS.slice(STEPS.indexOf(`- name: ${name}`));
            expect(s.slice(0, s.indexOf("run: |")), name).toContain("if: steps.built.outputs.ok == 'true'");
        }
        expect(STEPS).toContain('echo "unbuilt" > "$RUNNER_TEMP/autodeploy/unbuilt.txt"');
        expect(STEPS.slice(STEPS.indexOf("- name: Tell the relay about"))).toContain('if [ -s "$A/unbuilt.txt" ]; then');
    });

    it("builds and tests main's code with the pages, guards main and the live site, and deploys only after main is pushed", () => {
        const order = [
            "if node scripts/buildSite.mjs --check; then",
            "--branch-changes",
            "if ! node scripts/buildSite.mjs; then",
            "vitest run tests/site.test.ts tests/siteDemo.test.ts tests/sitePages.test.ts tests/siteAutodeploy.test.ts",
            "--guard-main",
            'git commit -q -F "$RUNNER_TEMP/autodeploy/message.txt"',
            "push -q origin HEAD:main",
            "--deploy-pages site",
            "--guard-pub",
            "git -C \"$pub\" push -q origin gh-pages",
            "node scripts/indexnow.mjs --wait",
            'push -q --force-with-lease="refs/heads/$b:$tip" origin --delete "$b"'
        ].map(s => STEPS.indexOf(s));
        for (let i = 0; i < order.length; i++) expect(order[i], String(i)).toBeGreaterThan(i === 0 ? 0 : order[i - 1]!);
        expect(WORKFLOW).toContain("corepack pnpm@9.8.0 install --frozen-lockfile --ignore-scripts");
        expect(WORKFLOW).toContain("working-directory: installer");
    });

    it("mails a refused branch once through the relay (the run stays green), and leaves that branch for the owner", () => {
        const tell = STEPS.slice(STEPS.indexOf("- name: Tell the relay about"));
        expect(tell).toMatch(/if: always\(\)[\s\S]*?if \[ -s "\$A\/refused.txt" \]; then/);
        // One mail per problem: the id hashes the problem (branch and tip), never the run.
        expect(tell).toContain('id="site-$(sort "$A/keys.txt" | sha256sum | cut -c1-16)"');
        expect(tell).not.toContain("GITHUB_RUN_ID");
        expect(tell).toContain("--track site");
        expect(tell).toContain("printf 'authorization: Bearer %s\\n' \"$WATCH_REPORT_SECRET\" | curl");
        expect(tell).not.toMatch(/exit "\$bad"/);
        expect(STEPS).toContain('echo "$1 $tip" >> "$RUNNER_TEMP/autodeploy/refused-tips.txt"');
        const del = WORKFLOW.slice(WORKFLOW.indexOf("- name: Delete the merged branches"), WORKFLOW.indexOf("- name: Tell the relay about"));
        expect(del).toContain('done 3< "$RUNNER_TEMP/autodeploy/merged.txt"');
        expect(del).not.toContain("refused.txt");
    });

    it("mails once, after deleting the merged branches, when the deploy was held for the privacy page", () => {
        const deploy = STEPS.slice(STEPS.indexOf("- name: Deploy the pages to subline.page"), STEPS.indexOf("- name: Remove the deploy key"));
        expect(deploy).toContain('node scripts/siteAutodeploy.mjs --deploy-pages site "$pub" || rc=$?');
        expect(deploy).toContain('if [ "$rc" = 4 ]; then echo "held" > "$RUNNER_TEMP/autodeploy/held.txt"; exit 0; fi');
        expect(deploy).toContain('[ "$rc" = 0 ] || exit "$rc"');
        // Held means nothing is staged, guarded or pushed.
        expect(deploy.indexOf("held.txt\"; exit 0")).toBeLessThan(deploy.indexOf("--guard-pub"));
        const fail = STEPS.slice(STEPS.indexOf("- name: Tell the relay about"));
        expect(fail).toContain('if [ -s "$A/held.txt" ]; then');
        expect(fail).toContain("Run scripts/publish-site.sh once");
    });

    it("pings IndexNow only with added and changed pages, never a removed one that answers 404", () => {
        expect(STEPS).toContain('git -C "$pub" diff --cached --name-only --diff-filter=AM > "$RUNNER_TEMP/autodeploy/live-ping.txt"');
        const step = STEPS.slice(STEPS.indexOf("- name: Tell search engines (IndexNow)"), STEPS.indexOf("- name: Delete the merged branches"));
        expect(step).toContain('"$RUNNER_TEMP/autodeploy/live-ping.txt"');
        expect(step).not.toContain("live-changed.txt");
    });

    it("deletes a merged branch only while it still points at the merged commit (a lease), so new commits on it survive", () => {
        expect(STEPS).toContain('echo "$b $tip" >> "$RUNNER_TEMP/autodeploy/merged.txt"');
        expect(STEPS).not.toMatch(/echo "\$b" >> "\$RUNNER_TEMP\/autodeploy\/merged.txt"/);
        const del = STEPS.slice(STEPS.indexOf("- name: Delete the merged branches"), STEPS.indexOf("- name: Fail the job"));
        expect(del).toContain("while read -r b tip <&3; do");
        const cmd = 'push -q --force-with-lease="refs/heads/$b:$tip" origin --delete "$b"';
        expect(del).toContain(cmd);
        // The same command on real repositories: a moved branch is kept, an unmoved one goes.
        const remote = mkdtempSync(join(tmpdir(), "subline-remote-"));
        git(remote, "init", "-q", "--bare", "-b", "main");
        const work = mkdtempSync(join(tmpdir(), "subline-work-"));
        git(work, "init", "-q", "-b", "main");
        git(work, "commit", "-q", "--allow-empty", "-m", "main");
        git(work, "remote", "add", "origin", remote);
        git(work, "push", "-q", "origin", "main", "main:refs/heads/claude/pages-moved", "main:refs/heads/claude/pages-still");
        const merged = git(work, "rev-parse", "HEAD").trim();
        git(work, "commit", "-q", "--allow-empty", "-m", "the agent's later page");
        git(work, "push", "-q", "origin", "HEAD:refs/heads/claude/pages-moved");
        const del1 = (b: string) => spawnSync("sh", ["-c", `git ${cmd}`], { cwd: work, encoding: "utf8", env: { ...process.env, b, tip: merged } });
        expect(del1("claude/pages-moved").status).not.toBe(0);
        expect(del1("claude/pages-still").status).toBe(0);
        const left = git(remote, "for-each-ref", "--format=%(refname)").trim().split("\n").sort();
        expect(left).toEqual(["refs/heads/claude/pages-moved", "refs/heads/main"]);
    });

    it("points the owner at the setup notes, and the notes name every step", () => {
        expect(WORKFLOW).toContain("docs/SITE-AUTODEPLOY.md");
        const doc = readFileSync(join(ROOT, "docs", "SITE-AUTODEPLOY.md"), "utf8");
        for (const s of ["ssh-keygen -t ed25519", "Deploy keys", "Allow write access", "SITE_DEPLOY_KEY", "Read and write permissions", "claude/pages-", "growth/log.md", "growth/notes/", "publish-site.sh"]) expect(doc, s).toContain(s);
        // The order: the privacy page goes live before the key, or the first run holds.
        expect(doc.indexOf("scripts/publish-site.sh")).toBeLessThan(doc.indexOf("Make the deploy key"));
    });
});

describe("the manual publish copies the whole site (scripts/siteMirror.sh)", () => {
    it("mirrors site/ (new pages in, old ones out), keeps CNAME and .nojekyll, drops vercel.json and /buy", () => {
        const root = mkdtempSync(join(tmpdir(), "subline-mirror-"));
        const dev = join(root, "dev");
        const pub = join(root, "pub");
        mkdirSync(join(dev, "site", "new-page"), { recursive: true });
        writeFileSync(join(dev, "site", "index.html"), "HOME");
        writeFileSync(join(dev, "site", "new-page", "index.html"), "NEW");
        writeFileSync(join(dev, "site", "vercel.json"), "{}");
        mkdirSync(join(pub, ".git"), { recursive: true });
        mkdirSync(join(pub, "old-page"), { recursive: true });
        mkdirSync(join(pub, "buy"), { recursive: true });
        writeFileSync(join(pub, "old-page", "index.html"), "OLD");
        writeFileSync(join(pub, ".git", "HEAD"), "ref: refs/heads/gh-pages\n");
        writeFileSync(join(pub, "CNAME"), "something\n");
        const r = spawnSync("bash", ["-c", `. "${join(ROOT, "scripts", "siteMirror.sh")}" && mirror_site "$1" "$2"`, "_", dev, pub], { encoding: "utf8" });
        expect(r.stderr).toBe("");
        expect(r.status).toBe(0);
        expect(readFileSync(join(pub, "new-page", "index.html"), "utf8")).toBe("NEW");
        expect(existsSync(join(pub, "old-page"))).toBe(false);
        expect(existsSync(join(pub, "buy"))).toBe(false);
        expect(existsSync(join(pub, "vercel.json"))).toBe(false);
        expect(readFileSync(join(pub, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/gh-pages\n");
        expect(readFileSync(join(pub, "CNAME"), "utf8")).toBe("subline.page\n");
        expect(existsSync(join(pub, ".nojekyll"))).toBe(true);
    });

    it("refuses a target that is not a gh-pages checkout, so --delete can never empty another folder", () => {
        const root = mkdtempSync(join(tmpdir(), "subline-mirror-"));
        mkdirSync(join(root, "dev", "site"), { recursive: true });
        writeFileSync(join(root, "dev", "site", "index.html"), "HOME");
        mkdirSync(join(root, "elsewhere"));
        writeFileSync(join(root, "elsewhere", "keep.txt"), "mine");
        const r = spawnSync("bash", ["-c", `. "${join(ROOT, "scripts", "siteMirror.sh")}" && mirror_site "$1" "$2"`, "_", join(root, "dev"), join(root, "elsewhere")], { encoding: "utf8" });
        expect(r.status).toBe(1);
        expect(r.stdout).toContain("is not a gh-pages checkout");
        expect(readFileSync(join(root, "elsewhere", "keep.txt"), "utf8")).toBe("mine");
    });

    it("stops publish-site.sh when origin/main has pages this checkout lacks, before anything is published", () => {
        for (const script of ["publish-site.sh"]) {
            const code = shCode(readFileSync(join(ROOT, "scripts", script), "utf8"));
            const fetch = code.indexOf('git_gh -C "$DEV" fetch -q origin main || stop');
            const guard = code.indexOf('git -C "$DEV" merge-base --is-ancestor origin/main HEAD || stop');
            expect(fetch, script).toBeGreaterThan(-1);
            expect(guard, script).toBeGreaterThan(fetch);
            expect(guard, script).toBeLessThan(code.indexOf("git_gh clone -q --branch gh-pages"));
        }
    });
});

describe("IndexNow (scripts/indexnow.mjs)", () => {
    it("maps changed pages to their addresses and leaves everything else out", () => {
        expect(urlsFor(["index.html", "korean-chat/index.html", "./privacy/index.html", "sitemap.xml", "og.png", KEY_FILE, "korean-chat/index.html", "CNAME", "../x/index.html", "A/index.html"]))
            .toEqual(["https://subline.page/", "https://subline.page/korean-chat/", "https://subline.page/privacy/"]);
        expect(urlsFor([])).toEqual([]);
    });

    it("sends the key and the key file's address with the list", () => {
        expect(payload(["https://subline.page/a/"])).toEqual({
            host: "subline.page", key: INDEXNOW_KEY, keyLocation: `https://subline.page/${KEY_FILE}`, urlList: ["https://subline.page/a/"]
        });
        expect(ENDPOINT).toBe("https://api.indexnow.org/indexnow");
    });

    it("never throws, and says what each answer means", async () => {
        const calls: any[] = [];
        const ok = await ping(["https://subline.page/a/"], { fetch: (u: string, o: any) => { calls.push([u, JSON.parse(o.body)]); return Promise.resolve({ status: 202 }); } });
        expect(ok).toEqual({ ok: true, status: 202, message: "OK: the addresses were received" });
        expect(calls[0][0]).toBe(ENDPOINT);
        expect((await ping(["x"], { fetch: () => Promise.reject(new Error("offline")) }))).toEqual({ ok: false, status: 0, message: "request failed: offline" });
        expect((await ping(["x"], { fetch: () => Promise.resolve({ status: 403 }) })).message).toContain("key problem");
        expect(statusMeaning(422)).toContain("key problem");
        expect(statusMeaning(429)).toContain("rate limited");
        expect(statusMeaning(500)).toBe("unexpected answer 500");
        let sent = 0;
        expect(await ping([], { fetch: () => { sent++; return Promise.resolve({ status: 200 }); } })).toMatchObject({ ok: true });
        expect(sent).toBe(0);
    });

    it("pings the pages that are live, names the rest, and never says a later deploy resends them", async () => {
        const run = async (answers: Record<string, number>, paths: string[]) => {
            const log: string[] = [];
            const sent: string[][] = [];
            let now = 0;
            await indexNowRun(["--wait", ...paths], {
                fetch: (u: string, o: any) => {
                    if (u === ENDPOINT) { sent.push(JSON.parse(o.body).urlList); return Promise.resolve({ status: 202 }); }
                    return Promise.resolve({ status: answers[u] ?? 200 });
                },
                now: () => now, sleep: (ms: number) => { now += ms; return Promise.resolve(); }, limitMs: 30_000,
                log: (l: string) => log.push(l)
            });
            return { log: log.join("\n"), sent };
        };
        const gone = await run({ "https://subline.page/gone/": 404 }, ["new-one/index.html", "gone/index.html"]);
        expect(gone.sent).toEqual([["https://subline.page/new-one/"]]);
        expect(gone.log).toContain("left out: https://subline.page/gone/");
        const noKey = await run({ [`https://subline.page/${KEY_FILE}`]: 404 }, ["new-one/index.html"]);
        expect(noKey.sent).toEqual([]);
        expect(noKey.log).toContain("the key file still did not answer 200");
        const all = await run({}, ["a/index.html", "b/index.html"]);
        expect(all.sent).toEqual([["https://subline.page/a/", "https://subline.page/b/"]]);
        expect(all.log).toContain("IndexNow: 2 address(es), HTTP 202");
        for (const r of [gone, noKey]) expect(r.log).not.toMatch(/next deploy/i);
        expect(statusMeaning(429)).not.toMatch(/next deploy/i);
    });

    it("waits until every page answers 200, and gives up after its limit with what is still missing", async () => {
        let now = 0;
        const answers: Record<string, number[]> = { a: [404, 200], b: [404, 404, 404, 404] };
        const deps = (limitMs: number) => ({
            fetch: (u: string) => Promise.resolve({ status: answers[u]!.shift() ?? 404 }),
            now: () => now, sleep: (ms: number) => { now += ms; return Promise.resolve(); }, limitMs
        });
        expect(await waitLive(["a"], deps(180_000))).toEqual([]);
        expect(await waitLive(["b"], deps(25_000))).toEqual(["b"]);
        expect(await waitLive(["c"], { ...deps(0), fetch: () => Promise.reject(new Error("dns")) })).toEqual(["c"]);
    });
});
