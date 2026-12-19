/**
 * scripts/publish-hotfix.sh: the publish run of a machine-made patch fix,
 * against a fake `gh` and local git repositories (never GitHub). Worst cases:
 * a fix for an older version, a press repeated after the release went out,
 * carried app files that are not the bytes v<base> published, an add-on zip
 * of another version or build (the release gate), a draft without one.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { beforeAll, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "publish-hotfix.sh");

// The committed tree's stamp (the test publishes a clone of HEAD).
const CLONE = mkdtempSync(join(tmpdir(), "subline-hotfix-head-"));
execFileSync("git", ["clone", "-q", "--no-local", ROOT, CLONE]);
const stamp = JSON.parse(execFileSync("node", ["-e", 'import("./scripts/stampBuild.mjs").then(m => console.log(JSON.stringify(m.computeStamp())))'], { cwd: CLONE, encoding: "utf8" }));
const VERSION: string = stamp.version, BUILD: string = stamp.buildId, BASE = "0.0.1";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

/** A fake gh: release view/download/create against DIR/releases/<tag>/, every call logged. */
const FAKE_GH = `#!/bin/bash
D="$FAKE_DIR"; echo "gh $*" >> "$D/log"
if [ "$1 $2" = "release view" ]; then
  if [ "$3" = "-R" ]; then
    n=$(( $(cat "$D/views" 2>/dev/null || echo 0) + 1 )); echo $n > "$D/views"
    if [ -f "$D/latest.after" ] && [ $n -ge 2 ]; then cat "$D/latest.after"; else cat "$D/latest"; fi; exit 0
  fi
  [ -d "$D/releases/$3" ] || exit 1
  case "$*" in *isDraft*) [ -f "$D/releases/$3/.draft" ] && echo true || echo false;; esac
  exit 0
fi
if [ "$1 $2" = "release delete" ]; then rm -rf "$D/releases/$3"; exit 0; fi
if [ "$1 $2" = "release download" ]; then
  tag="$3"; shift 3; dest=.; pats=()
  while [ $# -gt 0 ]; do case "$1" in -D) dest="$2"; shift 2;; -p) pats+=("$2"); shift 2;; *) shift;; esac; done
  mkdir -p "$dest"; for p in "\${pats[@]}"; do cp $D/releases/$tag/$p "$dest/" 2>/dev/null || true; done; exit 0
fi
if [ "$1 $2" = "release create" ]; then
  tag="$3"; mkdir -p "$D/releases/$tag"; shift 3
  while [ $# -gt 0 ]; do case "$1" in -R|--title|--notes-file) shift 2;; --latest) shift;; *) cp "$1" "$D/releases/$tag/"; shift;; esac; done
  echo "$tag" > "$D/latest"; exit 0
fi
exit 9
`;

/** A browser add-on zip: its manifest version and a Vencord bundle naming the build. */
function addon(dir: string, version: string, build: string) {
    const a = mkdtempSync(join(tmpdir(), "subline-hotfix-addon-"));
    mkdirSync(join(a, "dist"));
    writeFileSync(join(a, "manifest.json"), JSON.stringify({ manifest_version: 3, version }));
    writeFileSync(join(a, "dist", "Vencord.js"), `var BUILD_ID="${build}";`);
    const zip = join(dir, `subline-chromium-${VERSION}.zip`);
    execFileSync("rm", ["-f", zip]);
    execFileSync("zip", ["-q", "-r", zip, "."], { cwd: a });
}

function world() {
    const dir = mkdtempSync(join(tmpdir(), "subline-hotfix-"));
    const bin = join(dir, "bin"); mkdirSync(bin);
    writeFileSync(join(bin, "gh"), FAKE_GH); chmodSync(join(bin, "gh"), 0o755);
    // v<BASE>: two disk images, an installer, the add-on zip, and their sums.
    const base = join(dir, "releases", `v${BASE}`); mkdirSync(base, { recursive: true });
    const files: Record<string, string> = { [`Subline-${BASE}-arm64.dmg`]: "arm", [`Subline-${BASE}-x64.dmg`]: "intel", [`Subline-Setup-${BASE}.exe`]: "win", [`subline-chromium-${BASE}.zip`]: "addon" };
    for (const [n, c] of Object.entries(files)) writeFileSync(join(base, n), c);
    writeFileSync(join(base, "SHA256SUMS"), Object.entries(files).map(([n, c]) => `${sha(c)}  ${n}`).join("\n") + "\n");
    writeFileSync(join(dir, "latest"), `v${BASE}\n`);
    // The draft: the mod zip and its manifest at tag v<VERSION>, and the notes.
    const draft = join(dir, "draft"); mkdirSync(draft);
    const zip = Buffer.from("PK fake mod zip");
    writeFileSync(join(draft, `subline-mod-${BUILD}.zip`), zip);
    writeFileSync(join(draft, "subline-release.json"), JSON.stringify({
        format: 1, product: "subline", buildId: BUILD, pluginVersion: VERSION, publishedAt: "2026-11-03T00:00:00Z", signature: null,
        artifact: { name: `subline-mod-${BUILD}.zip`, url: `https://github.com/subline-page/subline/releases/download/v${VERSION}/subline-mod-${BUILD}.zip`, bytes: zip.length, sha256: sha(zip) }
    }, null, 2));
    writeFileSync(join(draft, "notes.md"), `# Subline ${VERSION}\n`);
    addon(draft, VERSION, BUILD);
    // Local stand-ins for subline-page/vctranslate and the dev repo.
    const g = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" });
    const src = join(dir, "vct.git"), seed = join(dir, "seed");
    g(dir, "init", "-q", "--bare", "-b", "main", src);
    g(dir, "init", "-q", "-b", "main", seed); writeFileSync(join(seed, "README.md"), "x");
    g(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "seed"); g(seed, "push", "-q", src, "main");
    const dev = join(dir, "dev.git"); g(dir, "init", "-q", "--bare", dev);
    // The fix commit: a throwaway clone of this checkout, so a tag never lands in the real repo.
    const rel = join(dir, "rel"); g(dir, "clone", "-q", "--no-local", ROOT, rel);
    for (const t of g(rel, "tag", "-l").split("\n").filter(Boolean)) g(rel, "tag", "-d", t);
    const run = (over: Record<string, string> = {}) => spawnSync("bash", [SCRIPT], {
        encoding: "utf8",
        env: {
            ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_DIR: dir, REL: rel, FILES: draft, VERSION, BASE,
            GH_PUBLISH: "pub-token", GH_DEV: "dev-token", TMPDIR: dir, SRC_REMOTE: src, DEV_REMOTE: dev, ...over
        }
    });
    return { dir, draft, src, dev, run, g };
}

// Real git clones, zips and a 0.2-MB source export per test: 3-17 s each under a full parallel run (2026-12-19). 120 s is headroom, honest.
describe("publish-hotfix.sh", { timeout: 120_000 }, () => {
    let w: ReturnType<typeof world>;
    beforeAll(() => { w = world(); });

    it("publishes: the source tag, the release with the carried app files and new sums, the dev tag", () => {
        const r = w.run();
        expect(r.stderr).not.toContain("STOP");
        expect(r.stdout.trim().split("\n").at(-1)).toBe("published");
        const rel = join(w.dir, "releases", `v${VERSION}`);
        for (const n of [`Subline-${BASE}-arm64.dmg`, `Subline-${BASE}-x64.dmg`, `Subline-Setup-${BASE}.exe`, `subline-chromium-${VERSION}.zip`, `subline-mod-${BUILD}.zip`, "subline-release.json", "SHA256SUMS"]) {
            expect(existsSync(join(rel, n)), n).toBe(true);
        }
        // The add-on is the new build's, never the one carried from v<base>.
        expect(existsSync(join(rel, `subline-chromium-${BASE}.zip`))).toBe(false);
        expect(readFileSync(join(rel, "SHA256SUMS"), "utf8")).toContain(`  subline-chromium-${VERSION}.zip`);
        const sums = readFileSync(join(rel, "SHA256SUMS"), "utf8");
        expect(sums).toContain(`${sha("arm")}  Subline-${BASE}-arm64.dmg`);
        expect(sums).toContain(`  subline-mod-${BUILD}.zip`);
        expect(readFileSync(join(w.dir, "latest"), "utf8").trim()).toBe(`v${VERSION}`);
        expect(w.g(w.dir, "--git-dir", w.src, "tag")).toContain(`v${VERSION}`);
        expect(w.g(w.dir, "--git-dir", w.dev, "tag")).toContain(`v${VERSION}`);
        // The plugin source went out, tests left behind.
        expect(w.g(w.dir, "--git-dir", w.src, "ls-tree", "-r", "--name-only", `v${VERSION}`)).toContain("src/userplugins/vcTranslate/index.tsx");
        expect(w.g(w.dir, "--git-dir", w.src, "ls-tree", "-r", "--name-only", `v${VERSION}`)).not.toContain("/tests/");
        // Tokens never on a command line gh or git logs.
        expect(readFileSync(join(w.dir, "log"), "utf8")).not.toContain("pub-token");
    });

    it("a press repeated after the release went out says so and changes nothing", () => {
        const before = readFileSync(join(w.dir, "log"), "utf8").split("\n").length;
        const r = w.run();
        expect(r.status).toBe(0);
        expect(r.stdout.trim().split("\n").at(-1)).toBe("already published");
        const calls = readFileSync(join(w.dir, "log"), "utf8").split("\n").slice(before - 1).join("\n");
        expect(calls).not.toContain("release create");
    });

    it("a fix for an older version stops before anything is public", () => {
        const x = world();
        writeFileSync(join(x.dir, "latest"), "v9.9.9\n");
        const r = x.run();
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("the latest release is v9.9.9");
        expect(readFileSync(join(x.dir, "log"), "utf8")).not.toContain("release create");
        expect(x.g(x.dir, "--git-dir", x.src, "tag")).toBe("");
    });

    it("carried files that are not v<base>'s bytes stop it", () => {
        const x = world();
        writeFileSync(join(x.dir, "releases", `v${BASE}`, `Subline-Setup-${BASE}.exe`), "tampered");
        const r = x.run();
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("do not match");
        expect(readFileSync(join(x.dir, "log"), "utf8")).not.toContain("release create");
    });

    it("a manifest that does not describe the zip stops it", () => {
        const x = world();
        writeFileSync(join(x.draft, `subline-mod-${BUILD}.zip`), "other bytes");
        const r = x.run();
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("manifest");
    });

    it("the release gate: an add-on zip of another version or build stops it before anything is public", () => {
        for (const [v, b, msg] of [["0.0.0", BUILD, "add-on zip is version 0.0.0"], [VERSION, "ffffffffffffffff", `add-on zip is not build ${BUILD}`]] as const) {
            const x = world();
            addon(x.draft, v, b);
            const r = x.run();
            expect(r.status).not.toBe(0);
            expect(r.stderr).toContain(msg);
            expect(existsSync(join(x.dir, "log")) ? readFileSync(join(x.dir, "log"), "utf8") : "").not.toContain("release create");
        }
    });

    it("a draft without the add-on zip stops it (everywhere or not at all)", () => {
        const x = world();
        execFileSync("rm", [join(x.draft, `subline-chromium-${VERSION}.zip`)]);
        const r = x.run();
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain(`the draft has no subline-chromium-${VERSION}.zip`);
    });

    it("carries v<base>'s app section into the new feed, pointed at the new tag (0.2.15 app update)", () => {
        const x = world();
        const base = join(x.dir, "releases", `v${BASE}`);
        const d = (name: string) => {
            const bytes = readFileSync(join(base, name));
            return { name, url: `https://github.com/subline-page/subline/releases/download/v${BASE}/${name}`, bytes: bytes.length, sha256: sha(bytes) };
        };
        writeFileSync(join(base, "subline-release.json"), JSON.stringify({
            format: 1, product: "subline", app: { version: BASE, mac: { arm64: d(`Subline-${BASE}-arm64.dmg`), x64: d(`Subline-${BASE}-x64.dmg`) }, win: { x64: d(`Subline-Setup-${BASE}.exe`) } }
        }));
        const r = x.run();
        expect(r.stderr).not.toContain("STOP");
        const feed = JSON.parse(readFileSync(join(x.dir, "releases", `v${VERSION}`, "subline-release.json"), "utf8"));
        expect(feed.buildId).toBe(BUILD);
        expect(feed.app.version).toBe(BASE);
        expect(feed.app.mac.arm64).toEqual({ ...d(`Subline-${BASE}-arm64.dmg`), url: `https://github.com/subline-page/subline/releases/download/v${VERSION}/Subline-${BASE}-arm64.dmg` });
        expect(feed.app.win.x64.url).toContain(`/v${VERSION}/Subline-Setup-${BASE}.exe`);
    });

    it("an app section that does not match the carried files stops it before anything is public", () => {
        const x = world();
        const base = join(x.dir, "releases", `v${BASE}`);
        const wrong = { name: `Subline-${BASE}-arm64.dmg`, url: "https://github.com/x", bytes: 3, sha256: sha("not arm") };
        writeFileSync(join(base, "subline-release.json"), JSON.stringify({ app: { version: BASE, mac: { arm64: wrong, x64: wrong }, win: {} } }));
        const r = x.run();
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("does not match the base feed");
        expect(readFileSync(join(x.dir, "log"), "utf8")).not.toContain("release create");
    });

    it("R8 a release from the owner's Mac that went out while this ran: stop right before the create, nothing released", () => {
        const x = world();
        writeFileSync(join(x.dir, "latest.after"), "v9.9.9\n");
        const r = x.run();
        expect(r.stderr).toContain("STOP: the latest release changed to v9.9.9 while this ran");
        expect(existsSync(join(x.dir, "releases", `v${VERSION}`))).toBe(false);
        expect(readFileSync(join(x.dir, "log"), "utf8")).not.toMatch(/release create/);
    });

    it("a draft a cut-off upload left (never public) is replaced; a published one stops it", () => {
        const x = world();
        const left = join(x.dir, "releases", `v${VERSION}`);
        mkdirSync(left, { recursive: true });
        writeFileSync(join(left, ".draft"), "");
        writeFileSync(join(left, "half-uploaded.dmg"), "x");
        const r = x.run({ RELEASE_KIND: "release from main" });
        expect(r.stderr).not.toContain("STOP");
        expect(r.stdout).toContain("replacing the draft");
        expect(r.stdout.trim().split("\n").at(-1)).toBe("published");
        expect(existsSync(join(left, "half-uploaded.dmg"))).toBe(false);
        expect(existsSync(join(left, `subline-mod-${BUILD}.zip`))).toBe(true);
        expect(x.g(x.dir, "--git-dir", x.dev, "tag", "-n1")).toContain("release from main");

        const y = world();
        mkdirSync(join(y.dir, "releases", `v${VERSION}`), { recursive: true });
        const s = y.run();
        expect(s.status).not.toBe(0);
        expect(s.stderr).toContain("exists (not latest)");
        expect(readFileSync(join(y.dir, "log"), "utf8")).not.toContain("release create");
    });

    it("a run cut off after the release (no dev tag): the next run says already published and adds only the dev tag", () => {
        const x = world();
        expect(x.run().stdout.trim().split("\n").at(-1)).toBe("published");
        x.g(x.dir, "--git-dir", x.dev, "tag", "-d", `v${VERSION}`);
        const before = readFileSync(join(x.dir, "log"), "utf8").split("\n").length;
        const r = x.run();
        expect(r.stdout.trim().split("\n").at(-1)).toBe("already published");
        expect(x.g(x.dir, "--git-dir", x.dev, "tag")).toContain(`v${VERSION}`);
        expect(readFileSync(join(x.dir, "log"), "utf8").split("\n").slice(before - 1).join("\n")).not.toContain("release create");
    });

    it("DRY_RUN pushes and creates nothing", () => {
        const x = world();
        const r = x.run({ DRY_RUN: "1" });
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("DRY RUN, would run: gh_pub release create");
        expect(readFileSync(join(x.dir, "log"), "utf8")).not.toContain("release create");
        expect(x.g(x.dir, "--git-dir", x.dev, "tag")).toBe("");
    });
});
