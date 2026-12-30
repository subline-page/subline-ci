/**
 * The compatibility track (owner rule 2026-11-07): the live release keeps
 * starting on Discord, and that never waits for feature work.
 *   scripts/compat.mjs      pin bump, version bump, boot alarms, release gate
 *   scripts/cwsPublish.mjs  the Chrome Web Store upload
 *   the workflows           live-boot.yml, compat-candidate.yml, and the
 *                           publish path's gate and store step
 * Worst cases first: a lost state, a Cloudflare page twice, a zip of another
 * build, a store that read another version, missing secrets.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { bootDecide, bootEvent, bootRow, bumpTexts, compatNotes, newestTag, nextPatch, preparedRelease, preparedText, releaseGateProblems, renderPin, testDiff, urgentEvent, urgentPlan } from "../../scripts/compat.mjs";
import { cwsLine, cwsPublish } from "../../scripts/cwsPublish.mjs";

const ROOT = join(import.meta.dirname, "..", "..");
const COMPAT = join(ROOT, "scripts", "compat.mjs");
const req = createRequire(import.meta.url);
const yaml = createRequire(req.resolve("electron-builder"))("js-yaml") as { load: (s: string) => any };
const load = (name: string) => { const source = readFileSync(join(ROOT, "ci", "public", "workflows", name), "utf8"); return { source, wf: yaml.load(source) }; };
const SHA = (c: string) => c.repeat(40);

describe("newest Vencord tag and the pin", () => {
    it("picks the highest vX.Y.Z by number, not by name, and skips other tags", () => {
        const tags = [
            { name: "v1.15.9", commit: { sha: SHA("a") } }, { name: "v1.15.16", commit: { sha: SHA("b") } },
            { name: "devbuild", commit: { sha: SHA("c") } }, { name: "v1.15.10", commit: { sha: SHA("d") } }, { name: "v2.0.0-rc1", commit: { sha: SHA("e") } }
        ];
        expect(newestTag(tags)).toEqual({ tag: "v1.15.16", version: "1.15.16", commit: SHA("b") });
        expect(newestTag([])).toBeNull();
        expect(newestTag({ message: "API rate limit" })).toBeNull();
    });
    it("rewrites only commit and version, keeps the comment, refuses a bad pin", () => {
        const text = readFileSync(join(ROOT, "installer", "vencord.pin.json"), "utf8");
        const r = renderPin(text, { commit: SHA("f"), version: "9.9.9" });
        const pin = JSON.parse(r.text);
        expect(pin).toMatchObject({ commit: SHA("f"), version: "9.9.9", repository: "https://github.com/Vendicated/Vencord.git" });
        expect(pin._comment).toEqual(JSON.parse(text)._comment);
        expect(r.old).toBe(JSON.parse(text).version);
        expect(() => renderPin(text, { commit: "abc", version: "9.9.9" })).toThrow();
        expect(() => renderPin(text, { commit: SHA("f"), version: "v9.9.9" })).toThrow();
    });
    it("the version bump moves all three places (feed, installer, add-on) or none", () => {
        const texts = Object.fromEntries(["package.json", "installer/package.json", "installer/scripts/webManifest.mjs"].map(f => [f, readFileSync(join(ROOT, f), "utf8")]));
        const out = bumpTexts(texts, "9.9.9");
        expect(JSON.parse(out["package.json"]!).version).toBe("9.9.9");
        expect(JSON.parse(out["installer/package.json"]!).version).toBe("9.9.9");
        expect(out["installer/scripts/webManifest.mjs"]).toContain('export const ADDON_VERSION = "9.9.9";');
        // Same version again: one place did not change, so the bump refuses.
        expect(() => bumpTexts(out, "9.9.9")).toThrow(/did not change/);
    });
    it("the notes say only what changed", () => {
        expect(compatNotes("0.2.12", "1.15.16", "1.15.17")).toContain("Subline now runs on Vencord 1.15.17 (was 1.15.16). Nothing else changes.");
    });
});

describe("live boot alarms", () => {
    const row = (over: Partial<ReturnType<typeof bootRow>> = {}) => ({ target: "store", channel: "stable", verdict: "pass" as const, build: 667580, version: "0.2.11", why: "", ...over });

    it("a FAIL alarms once per build and version, again for a new build", () => {
        const a = bootDecide(null, [row({ verdict: "fail" })], "2026-11-07");
        expect(a.alarms.map(x => x.id)).toEqual(["boot-fail-store-stable-667580-0.2.11"]);
        const b = bootDecide(a.state, [row({ verdict: "fail" })], "2026-11-07");
        expect(b.alarms).toEqual([]);
        const c = bootDecide(b.state, [row({ verdict: "fail", build: 667600 })], "2026-11-07");
        expect(c.alarms).toHaveLength(1);
    });
    it("one inconclusive never alarms; two in a row do, once a day", () => {
        const a = bootDecide(null, [row({ verdict: "inconclusive" })], "2026-11-07");
        expect(a.alarms).toEqual([]);
        const b = bootDecide(a.state, [row({ verdict: "inconclusive" })], "2026-11-07");
        expect(b.alarms.map(x => x.kind)).toEqual(["unsure"]);
        expect(bootDecide(b.state, [row({ verdict: "inconclusive" })], "2026-11-07").alarms).toEqual([]);
        expect(bootDecide(b.state, [row({ verdict: "inconclusive" })], "2026-11-08").alarms).toHaveLength(1);
        // A pass in between starts the count again.
        const p = bootDecide(a.state, [row()], "2026-11-07");
        expect(bootDecide(p.state, [row({ verdict: "inconclusive" })], "2026-11-07").alarms).toEqual([]);
    });
    it("an inconclusive right after a FAIL of the same build sends no second mail", () => {
        const f = bootDecide(null, [row({ verdict: "fail" })], "2026-11-07");
        const i1 = bootDecide(f.state, [row({ verdict: "inconclusive" })], "2026-11-07");
        expect(bootDecide(i1.state, [row({ verdict: "inconclusive" })], "2026-11-07").alarms).toEqual([]);
    });
    it("channels not checked this run keep their state; a lost state still alarms (never silent)", () => {
        const a = bootDecide(null, [row({ channel: "canary", verdict: "inconclusive" })], "2026-11-07");
        const b = bootDecide(a.state, [row({ channel: "stable" })], "2026-11-07");
        expect(b.state.keys["store:canary"]!.streak).toBe(1);
        expect(bootDecide({ garbage: true } as any, [row({ verdict: "fail" })], "2026-11-07").alarms).toHaveLength(1);
    });
    it("the relay event: one per kind, a stable id, plain text naming channel, build and that Discord does not start", () => {
        const { alarms } = bootDecide(null, [row({ verdict: "fail", why: "Discord rendered without the add-on but NOT with it." }), row({ channel: "ptb", build: 667600, verdict: "fail" })], "2026-11-07");
        const e = bootEvent(alarms, "fail", "https://github.com/surfer05/subline-dev/actions/runs/1", true);
        expect(e).toMatchObject({ v: 1, kind: "human", track: "boot", target: "live", builds: { stable: 667580, ptb: 667600 } });
        expect(e.id).toMatch(/^boot-fail-[0-9a-f]{16}$/);
        expect(e.id).toBe(bootEvent([...alarms].reverse(), "fail", "x", false).id);
        expect(e.reason).toContain("Discord Stable 667580 does not start with Subline 0.2.11 (the Chrome Web Store add-on).");
        expect(e.reason).toContain("A Vencord update candidate was started.");
        expect(bootEvent(alarms, "unsure", "x", false)).toBeNull();
    });
    it("reads bootCheck.mjs reports: label, add-on version, Discord build", () => {
        expect(bootRow({ label: "feed", addonVersion: "0.2.11", channel: "ptb", verdict: "fail", why: "w", withAddon: { buildNumber: 5 }, control: { buildNumber: 4 } }))
            .toEqual({ target: "feed", channel: "ptb", verdict: "fail", why: "w", build: 5, version: "0.2.11" });
    });
    it("the boot check writes the label and the add-on version into its report", () => {
        const src = readFileSync(join(ROOT, "scripts", "bootCheck.mjs"), "utf8");
        expect(src).toContain("const report = { label, addonVersion, channel");
    });
});

describe("release gate: feed version = add-on version = build id", () => {
    const BUILD = "0123456789abcdef";
    function zip(version: string, vencord: string) {
        const d = mkdtempSync(join(tmpdir(), "subline-gate-"));
        mkdirSync(join(d, "a", "dist"), { recursive: true });
        writeFileSync(join(d, "a", "manifest.json"), JSON.stringify({ version }));
        writeFileSync(join(d, "a", "dist", "Vencord.js"), vencord);
        execFileSync("zip", ["-q", "-r", join(d, "z.zip"), "."], { cwd: join(d, "a") });
        writeFileSync(join(d, "feed.json"), JSON.stringify({ pluginVersion: "0.2.12", buildId: BUILD }));
        return d;
    }
    const gate = (d: string) => spawnSync("node", [COMPAT, "release-gate", "--feed", join(d, "feed.json"), "--zip", join(d, "z.zip"), "--version", "0.2.12", "--build", BUILD], { encoding: "utf8" });

    it("passes when all three agree", () => {
        const r = gate(zip("0.2.12", `x="${BUILD}"`));
        expect(r.status).toBe(0);
    });
    it("refuses an add-on of another version, or of another build", () => {
        const v = gate(zip("0.2.11", `x="${BUILD}"`));
        expect(v.status).toBe(1);
        expect(v.stderr).toContain("the add-on zip is version 0.2.11, not 0.2.12");
        const b = gate(zip("0.2.12", `x="ffffffffffffffff"`));
        expect(b.status).toBe(1);
        expect(b.stderr).toContain(`the add-on zip is not build ${BUILD}`);
    });
    it("refuses a feed of another version or build, and a missing zip", () => {
        expect(releaseGateProblems({ feed: { pluginVersion: "0.2.11", buildId: "x" }, version: "0.2.12", buildId: BUILD, addonManifest: { version: "0.2.12" }, vencordJs: BUILD })).toHaveLength(2);
        expect(releaseGateProblems({ feed: null, version: "0.2.12", buildId: BUILD, addonManifest: null, vencordJs: null })).toHaveLength(3);
    });
});

describe("tests: only a failure new on the candidate stops it", () => {
    const rep = (root: string, failed: string[], total = 5) => ({ numTotalTests: total, testResults: [{ name: `${root}/src/userplugins/vcTranslate/tests/a.test.ts`, status: failed.length ? "failed" : "passed", assertionResults: ["A", "B", "C"].map(t => ({ fullName: t, status: failed.includes(t) ? "failed" : "passed" })) }] });
    it("a failure the live release shares (a macOS-only test on Linux) is not counted; a new one is", () => {
        expect(testDiff(rep("/t/base", ["A"]), rep("/t/new", ["A"]))).toMatchObject({ ok: true, shared: ["src/userplugins/vcTranslate/tests/a.test.ts > A"] });
        expect(testDiff(rep("/t/base", ["A"]), rep("/t/new", ["A", "B"]))).toMatchObject({ ok: false, added: ["src/userplugins/vcTranslate/tests/a.test.ts > B"] });
    });
    it("a missing candidate report, or no tests at all, never passes", () => {
        expect(testDiff(rep("/t/base", []), null).ok).toBe(false);
        expect(testDiff(rep("/t/base", []), rep("/t/new", [], 0)).ok).toBe(false);
        // A missing base report: every candidate failure counts.
        expect(testDiff(null, rep("/t/new", ["C"])).ok).toBe(false);
    });
});

describe("Chrome Web Store upload", () => {
    const env = { CWS_CLIENT_ID: "cid", CWS_CLIENT_SECRET: "csec", CWS_REFRESH_TOKEN: "rt", CWS_PUBLISHER_ID: "pub" };
    const zipFile = (() => { const d = mkdtempSync(join(tmpdir(), "subline-cws-")); writeFileSync(join(d, "a.zip"), "PK"); return join(d, "a.zip"); })();
    function google(answers: Record<string, unknown[]>) {
        const calls: Array<{ url: string; init: any }> = [];
        const fetchFn = (async (url: string, init: any) => {
            calls.push({ url, init });
            const key = Object.keys(answers).find(k => url.includes(k))!;
            const [status, body] = answers[key] as [number, unknown];
            return new Response(JSON.stringify(body), { status });
        }) as unknown as typeof fetch;
        return { calls, fetchFn };
    }

    it("missing secrets: nothing is sent, the result says which ones wait", async () => {
        const { calls, fetchFn } = google({});
        const r = await cwsPublish({ zip: zipFile, version: "0.2.12", item: "eenbmffpbhjoadmigpnhidcoafmcncaa", env: { CWS_CLIENT_ID: "x" }, fetchFn });
        expect(r.state).toBe("waiting");
        expect(r.why).toContain("CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN, CWS_PUBLISHER_ID");
        expect(calls).toHaveLength(0);
        expect(cwsLine(r, "0.2.12")).toContain("waiting for the secrets");
        // Never a manual upload (owner, 2026-12-19): the retry is a workflow dispatch.
        expect(cwsLine(r, "0.2.12")).toContain("dispatch store-upload.yml with version 0.2.12");
        expect(cwsLine({ state: "failed", why: "x" }, "0.2.12")).toContain("store-upload.yml tries again by itself every hour");
        expect(cwsLine(r, "0.2.12") + cwsLine({ state: "failed", why: "x" }, "0.2.12")).not.toMatch(/by hand/);
    });
    it("uploads, waits for the upload, checks the version, publishes", async () => {
        const { calls, fetchFn } = google({
            "oauth2.googleapis.com/token": [200, { access_token: "at" }],
            ":upload": [200, { uploadState: "IN_PROGRESS", crxVersion: "0.2.12" }],
            ":fetchStatus": [200, { lastAsyncUploadState: "SUCCEEDED" }],
            ":publish": [200, { state: "PENDING_REVIEW" }]
        });
        const r = await cwsPublish({ zip: zipFile, version: "0.2.12", item: "eenbmffpbhjoadmigpnhidcoafmcncaa", env, fetchFn, sleep: async () => {} });
        expect(r).toMatchObject({ state: "submitted", itemState: "PENDING_REVIEW" });
        expect(calls.map(c => c.url)).toEqual([
            "https://oauth2.googleapis.com/token",
            "https://chromewebstore.googleapis.com/upload/v2/publishers/pub/items/eenbmffpbhjoadmigpnhidcoafmcncaa:upload",
            "https://chromewebstore.googleapis.com/v2/publishers/pub/items/eenbmffpbhjoadmigpnhidcoafmcncaa:fetchStatus",
            "https://chromewebstore.googleapis.com/v2/publishers/pub/items/eenbmffpbhjoadmigpnhidcoafmcncaa:publish"
        ]);
        expect(calls[1]!.init.headers.authorization).toBe("Bearer at");
    });
    it("a store that read another version is not published", async () => {
        const { calls, fetchFn } = google({ "oauth2": [200, { access_token: "at" }], ":upload": [200, { uploadState: "SUCCEEDED", crxVersion: "0.2.11" }], ":publish": [200, {}] });
        const r = await cwsPublish({ zip: zipFile, version: "0.2.12", item: "i", env, fetchFn });
        expect(r.state).toBe("failed");
        expect(r.why).toContain("read version 0.2.11");
        expect(calls.some(c => c.url.includes(":publish"))).toBe(false);
    });
    it("a refused token or upload says which step and never echoes a secret", async () => {
        const { fetchFn } = google({ "oauth2": [400, { error: "invalid_grant", error_description: "Token has been expired or revoked." }] });
        const r = await cwsPublish({ zip: zipFile, version: "0.2.12", item: "i", env, fetchFn });
        expect(r.state).toBe("failed");
        expect(r.why).toBe("token: HTTP 400 Token has been expired or revoked.");
        expect(JSON.stringify(r)).not.toMatch(/csec|"rt"/);
    });
});

describe("an urgent upstream fix (vencord-watch.yml): the only Vencord change that starts a candidate", () => {
    const u = (c: string, isNew = true, why = "") => ({ sha: SHA(c), title: `Fix crash ${c}`, why, isNew });
    // Main runs 0 (the live pin) -> a -> b (in v1.15.17) -> c -> d (in no tag yet).
    const order = ["0", "a", "b", "c", "d"].map(SHA);
    const tagged = [SHA("0"), SHA("a"), SHA("b")];
    const has = (calls: string[] = []) => async (sha: string, ref: string) => {
        calls.push(`${sha.slice(0, 1)} in ${ref.length === 40 ? ref.slice(0, 1) : ref}`);
        if (ref === "v1.15.17") return tagged.includes(sha);
        return order.indexOf(sha) <= order.indexOf(ref) && order.indexOf(ref) >= 0;
    };
    it("every due fix in the tag: a candidate on the tag", async () => {
        expect(await urgentPlan([u("a"), u("b")], "v1.15.17", SHA("0"), has())).toEqual({ kind: "tag", ref: "v1.15.17", due: [SHA("a"), SHA("b")] });
    });
    it("a due fix in no tag yet: a candidate on the Vencord main commit of the newest due fix, which holds them all (0.2.12, a846785)", async () => {
        expect(await urgentPlan([u("a"), u("c")], "v1.15.17", SHA("0"), has())).toEqual({ kind: "main", ref: SHA("c"), due: [SHA("a"), SHA("c")] });
        expect(await urgentPlan([u("d")], "v1.15.17", SHA("0"), has())).toEqual({ kind: "main", ref: SHA("d"), due: [SHA("d")] });
        // The tag's fixes are never dropped for the main commit: it contains them, or no plan.
        const calls: string[] = [];
        await urgentPlan([u("a"), u("b"), u("d")], "v1.15.17", SHA("0"), has(calls));
        expect(calls).toEqual(expect.arrayContaining(["a in d", "b in d"]));
    });
    it("the live pin has every urgent fix: none, whatever the tags hold", async () => {
        expect(await urgentPlan([u("a"), u("c")], "v1.15.17", SHA("c"), has())).toEqual({ kind: "none", due: [] });
        expect(await urgentPlan([], "v1.15.17", SHA("0"), has())).toEqual({ kind: "none", due: [] });
        expect(await urgentPlan([{ sha: "not-a-sha" }, null as any], "v1.15.17", SHA("0"), async () => false)).toEqual({ kind: "none", due: [] });
    });
    it("no tag read: a main candidate, never a tag candidate on a guess", async () => {
        expect(await urgentPlan([u("a")], "", SHA("0"), has())).toEqual({ kind: "main", ref: SHA("a"), due: [SHA("a")] });
    });
    it("due fixes not on one line (the newest does not hold an older one): an error, never a candidate that drops one", async () => {
        const split = async (sha: string, ref: string) => ref === SHA("0") || ref === "v1.15.17" ? false : sha === ref;
        await expect(urgentPlan([u("a"), u("c")], "v1.15.17", SHA("0"), split)).rejects.toThrow("not on one line");
    });
    it("a GitHub error is an error (the watch reports could-not-run), never 'nothing due'", async () => {
        await expect(urgentPlan([u("a")], "v1.15.17", SHA("0"), async () => { throw new Error("HTTP 502"); })).rejects.toThrow("HTTP 502");
    });
    it("the CLI: none due is exit 3 with no output; a plan prints kind, ref and the due SHAs", () => {
        const dir = mkdtempSync(join(tmpdir(), "plan-"));
        writeFileSync(join(dir, "urgent.json"), "[]");
        const r = spawnSync(process.execPath, [COMPAT, "urgent-plan", "--urgent", join(dir, "urgent.json"), "--tag", "v1.15.17", "--live", SHA("0")], { encoding: "utf8" });
        expect(r.status).toBe(3);
        expect(r.stdout).toBe("");
    });
    it("the relay event: only new urgent fixes, each with the model's why, a stable id hashed from their SHAs, so the relay mails once", () => {
        const e = urgentEvent([u("a", false), u("b", true, "Every toast\ncrashes Discord."), u("c")], "https://github.com/surfer05/subline-dev/actions/runs/1", "A candidate was started.")!;
        expect(e).toMatchObject({ v: 1, kind: "human", track: "watch", target: "live" });
        expect(e.id).toMatch(/^watch-urgent-[0-9a-f]{16}$/);
        expect(e.id).toBe(urgentEvent([u("c"), u("b")], "x", "")!.id);
        expect(e.id).not.toBe(urgentEvent([u("b")], "x", "")!.id);
        expect(e.reason).toContain(`bbbbbbb Fix crash b (https://github.com/Vendicated/Vencord/commit/${SHA("b")}). Why urgent: Every toast crashes Discord.`);
        expect(e.reason).toContain(`ccccccc Fix crash c (https://github.com/Vendicated/Vencord/commit/${SHA("c")}).`);
        expect(e.reason).not.toContain("aaaaaaa");
        expect(e.reason).toContain("A candidate was started.");
        expect(urgentEvent([u("a", false)], "x", "")).toBeNull();
    });
});

describe("the next release is being prepared (next/release-<live + 1>): no candidate takes its number", () => {
    // 2026-11-17: live 0.2.11, the real 0.2.12 on next/release-0.2.12 (Vencord 1.15.17), and a
    // machine "Subline 0.2.12" was started anyway. a and b are urgent fixes in v1.15.18.
    // 2026-11-20: n (Vencord's Notices fix 4611397) was on Vencord main in no tag, the 0.2.12 pin
    // lacked it, and the watch said 0.2.12 "already has these fixes".
    const u = (c: string, title = `Fix crash ${c}`) => ({ sha: SHA(c), title, isNew: true });
    const PIN = SHA("9");
    // main's pin: the urgent list holds the fixes after it (vencordWatch.mjs).
    const BASE = SHA("8");
    const pinText = JSON.stringify({ _comment: ["kept"], commit: PIN, version: "1.15.17" });
    const NOTICES = "4611397450e6f56cbe696e60d824205093e990e7";
    const notices = { sha: NOTICES, title: "fix & improve Notices (#4825)", isNew: true };
    const io = (o: Partial<{ branch: boolean; released: boolean; pin: string | null; inPin: string[]; inTag: string[]; baseInPin: boolean }> = {}) => {
        const calls: string[] = [];
        const compared: string[] = [];
        return {
            calls,
            compared,
            branch: async (n: string) => { calls.push(`branch ${n}`); return o.branch ?? true; },
            released: async (t: string) => { calls.push(`released ${t}`); return o.released ?? false; },
            pin: async (r: string) => { calls.push(`pin ${r}`); return o.pin === undefined ? pinText : o.pin; },
            // a and b are in the tag (inTag) and in the pin (inPin) unless a test says otherwise.
            has: async (sha: string, ref: string) => {
                compared.push(`${sha.slice(0, 7)} in ${ref.length === 40 ? ref.slice(0, 7) : ref}`);
                if (sha === BASE) return ref === PIN ? (o.baseInPin ?? true) : true;
                if (ref === "v1.15.18") return (o.inTag ?? [SHA("a"), SHA("b")]).includes(sha);
                if (ref === PIN) return (o.inPin ?? [SHA("a"), SHA("b")]).includes(sha);
                return false;
            }
        };
    };
    const run = (x: ReturnType<typeof io>, urgent = [u("a"), u("b")]) => preparedRelease({ live: "0.2.11", urgent, tag: "v1.15.18", io: x, basePin: BASE });

    it("an urgent fix in no Vencord tag yet, which the pin lacks: lacks, named, never 'already has' (2026-11-20)", async () => {
        const urgent = [u("a"), notices];
        const r = await run(io({ inTag: [SHA("a")], inPin: [SHA("a")] }), urgent);
        expect(r).toMatchObject({ state: "prepared-lacks", lacking: [NOTICES], tagged: [] });
        const text = preparedText(r, "v1.15.18", urgent);
        expect(text).toBe("Subline 0.2.12 is being prepared but lacks Vencord fix 4611397 'fix & improve Notices (#4825)' (not in a Vencord release yet): put it in 0.2.12 (installer/vencord.pin.json on next/release-0.2.12).");
        expect(text).not.toContain("already has");
    });

    it("every urgent fix is checked against the pin, tagged or not, not only the newest tag's or the last 20", async () => {
        const urgent = Array.from({ length: 25 }, (_, i) => ({ sha: (0xa0 + i).toString(16).repeat(20), title: `Fix ${i}`, isNew: true }));
        const x = io({ inTag: [], inPin: urgent.slice(1).map(f => f.sha) });
        const r = await run(x, urgent);
        expect(r).toMatchObject({ state: "prepared-lacks", lacking: [urgent[0]!.sha], tagged: [] });
        for (const f of urgent) expect(x.compared).toContain(`${f.sha.slice(0, 7)} in 9999999`);
        // Every fix in the pin: only then "already has".
        const all = await run(io({ inTag: [], inPin: urgent.map(f => f.sha) }), urgent);
        expect(all).toMatchObject({ state: "prepared", lacking: [], tagged: [] });
        expect(preparedText(all, "v1.15.18", urgent)).toBe("Subline 0.2.12 is being prepared (next/release-0.2.12) and already has these fixes: no candidate.");
    });

    it("a prepared pin older than main's (the list does not hold the fixes between): never 'already has'", async () => {
        const r = await run(io({ baseInPin: false }));
        expect(r.state).toBe("prepared-unread");
        expect(r.why).toBe("its Vencord pin 9999999 is older than main's 8888888, so the urgent fixes between them are not checked");
        const text = preparedText(r, "v1.15.18");
        expect(text).toBe("Subline 0.2.12 is being prepared (next/release-0.2.12) but whether it has the urgent Vencord fixes is not known (its Vencord pin 9999999 is older than main's 8888888, so the urgent fixes between them are not checked): no candidate. Check installer/vencord.pin.json on next/release-0.2.12.");
        expect(text).not.toContain("already has");
        // Even with nothing urgent listed.
        expect((await run(io({ baseInPin: false }), [])).state).toBe("prepared-unread");
    });

    it("some lacking fixes in a Vencord release and some not: each says which; plural", async () => {
        const urgent = [u("a"), u("b"), notices];
        const r = await run(io({ inTag: [SHA("a"), SHA("b")], inPin: [SHA("a")] }), urgent);
        expect(r).toMatchObject({ state: "prepared-lacks", lacking: [SHA("b"), NOTICES], tagged: [SHA("b")] });
        expect(preparedText(r, "v1.15.18", urgent)).toBe("Subline 0.2.12 is being prepared but lacks Vencord fixes bbbbbbb 'Fix crash b' (in Vencord v1.15.18), 4611397 'fix & improve Notices (#4825)' (not in a Vencord release yet): put them in 0.2.12 (installer/vencord.pin.json on next/release-0.2.12).");
    });

    it("a malformed or repeated entry is skipped, never counted as had", async () => {
        const urgent = [notices, { sha: "4611397", title: "short", isNew: true }, { sha: NOTICES, title: "again", isNew: true }, null as any, { title: "no sha" } as any];
        const r = await run(io({ inTag: [] }), urgent);
        expect(r).toMatchObject({ state: "prepared-lacks", lacking: [NOTICES], tagged: [] });
    });

    it("the next patch, never 0.3.0", () => {
        expect(nextPatch("0.2.11")).toBe("0.2.12");
        expect(nextPatch("v0.2.9")).toBe("0.2.10");
        expect(() => nextPatch("")).toThrow("not a version");
        expect(() => nextPatch("0.2")).toThrow("not a version");
    });

    it("no such branch: free, and nothing else is read", async () => {
        const x = io({ branch: false });
        const r = await run(x);
        expect(r).toMatchObject({ state: "free", next: "0.2.12", branch: "next/release-0.2.12" });
        expect(x.calls).toEqual(["branch next/release-0.2.12"]);
        expect(preparedText(r, "v1.15.18")).toBe("No Subline 0.2.12 is being prepared (no branch next/release-0.2.12): a candidate may start.");
    });

    it("the branch exists but v0.2.12 is out already on subline-page/subline: free", async () => {
        const x = io({ released: true });
        expect(await run(x)).toMatchObject({ state: "free", why: "v0.2.12 is out already" });
        expect(x.calls).toEqual(["branch next/release-0.2.12", "released v0.2.12"]);
    });

    it("the pin cannot be read (missing, not JSON, no 40-hex commit): never free, so no candidate", async () => {
        for (const pin of [null, "{not json", "null", JSON.stringify({ version: "1.15.17" }), JSON.stringify({ commit: "795ed0f", version: "1.15.17" })]) {
            const r = await run(io({ pin }));
            expect(r.state, String(pin)).toBe("prepared-unread");
            expect(preparedText(r, "v1.15.18"), String(pin)).toMatch(/^Subline 0\.2\.12 is being prepared \(next\/release-0\.2\.12\) but whether it has the urgent Vencord fixes is not known \(.+\): no candidate\. Check installer\/vencord\.pin\.json on next\/release-0\.2\.12\.$/);
        }
        expect((await run(io({ pin: null }))).why).toBe("the branch has no installer/vencord.pin.json");
    });

    it("GitHub cannot tell (branch, tag, pin or compare): an error (the step fails, no candidate), never free", async () => {
        const boom = async () => { throw new Error("HTTP 502"); };
        await expect(run({ ...io(), branch: boom })).rejects.toThrow("HTTP 502");
        await expect(run({ ...io(), released: boom })).rejects.toThrow("HTTP 502");
        await expect(run({ ...io(), pin: boom })).rejects.toThrow("HTTP 502");
        await expect(run({ ...io(), has: boom })).rejects.toThrow("HTTP 502");
        await expect(preparedRelease({ live: "", urgent: [], tag: "v1.15.18", io: io() })).rejects.toThrow("not a version");
    });

    it("the prepared pin has every urgent fix: prepared, no candidate", async () => {
        const r = await run(io());
        expect(r).toMatchObject({ state: "prepared", pin: { commit: PIN, version: "1.15.17" }, lacking: [], tagged: [] });
        expect(preparedText(r, "v1.15.18")).toBe("Subline 0.2.12 is being prepared (next/release-0.2.12) and already has these fixes: no candidate.");
    });

    it("the prepared pin lacks some: prepared-lacks, the fixes named, where to put them named", async () => {
        const r = await run(io({ inPin: [SHA("a")] }));
        expect(r).toMatchObject({ state: "prepared-lacks", lacking: [SHA("b")], tagged: [SHA("b")] });
        expect(preparedText(r, "v1.15.18", [u("a"), u("b")])).toBe("Subline 0.2.12 is being prepared but lacks Vencord fix bbbbbbb 'Fix crash b' (in Vencord v1.15.18): put it in 0.2.12 (installer/vencord.pin.json on next/release-0.2.12).");
        const all = await run(io({ inPin: [] }));
        expect(all.lacking).toEqual([SHA("a"), SHA("b")]);
        // One line, whatever the titles hold (it goes through GITHUB_OUTPUT).
        expect(preparedText(all, "v1.15.18", [{ sha: SHA("a"), title: "Fix\nmulti\r\nline" }])).not.toMatch(/[\r\n]/);
        expect(preparedText(all, "v1.15.18", [])).toContain("aaaaaaa (in Vencord v1.15.18), bbbbbbb (in Vencord v1.15.18)");
        // More than four: four named, then how many more.
        const many = [u("a"), u("b"), u("c"), u("d"), u("e"), u("f")];
        const six = await run(io({ inPin: [], inTag: [] }), many);
        expect(preparedText(six, "v1.15.18", many)).toContain("'Fix crash d' (not in a Vencord release yet), and 2 more: put them in 0.2.12");
    });

    it("the CLI: a bad --repo is an error (exit 2), never free", () => {
        const dir = mkdtempSync(join(tmpdir(), "prepared-"));
        writeFileSync(join(dir, "urgent.json"), "[]");
        const r = spawnSync(process.execPath, [COMPAT, "prepared", "--live", "0.2.11", "--urgent", join(dir, "urgent.json"), "--tag", "v1.15.18"], { encoding: "utf8" });
        expect(r.status).toBe(2);
        expect(r.stdout).toBe("");
        expect(r.stderr).toContain("--repo is not OWNER/NAME");
    });
});

describe("the workflows of the compatibility track", () => {
    const noInputsInRun = (steps: Array<Record<string, any>>) => {
        for (const s of steps) expect(String(s.run ?? "")).not.toMatch(/\$\{\{\s*(inputs|github\.event|secrets)/);
    };
    const pinned = (steps: Array<Record<string, any>>) => { for (const s of steps.filter(x => x.uses)) expect(String(s.uses)).toMatch(/@[0-9a-f]{40}$/); };
    const secretSteps = (steps: Array<Record<string, any>>, secret: string) => steps.filter(s => JSON.stringify(s).includes(`secrets.${secret}`)).map(s => s.name);

    describe("live-boot.yml", () => {
        const { source, wf } = load("live-boot.yml");
        const on = wf.on ?? wf[true as any];
        const steps = wf.jobs.boot.steps as Array<Record<string, any>>;
        it("runs when started (by patch-check for a new Discord build) and once a day, never cancelled or dropped", () => {
            expect(Object.keys(on).sort()).toEqual(["schedule", "workflow_dispatch"]);
            expect(on.schedule).toHaveLength(1);
            expect(wf.concurrency).toBeUndefined();
        });
        it("checks the live add-ons: the store's, and the feed release's zip when the versions differ", () => {
            const get = steps.find(s => s.name === "Get the live add-ons")!.run as string;
            expect(get).toContain("x=id%3D${STORE_ID}%26uc");
            expect(get).toContain("releases/latest/download/subline-chromium-$fv.zip");
            expect(get).toContain('[ "$fv" != "$sv" ]');
        });
        it("alarms through the relay only; keeps the old memory when the relay was not told", () => {
            expect(secretSteps(steps, "WATCH_REPORT_SECRET")).toEqual(["Tell the relay"]);
            expect(steps.find(s => s.name === "Tell the relay")!.run).toContain("printf 'authorization: Bearer %s\\n' \"$WATCH_REPORT_SECRET\" | curl");
            expect(steps.find(s => s.name?.startsWith("Keep the memory"))!.run).toContain('[ "$TOLD" = failure ]');
            // DEV_PUSH_TOKEN only checks out the private code (public CI repo, 2026-12-11).
            expect(source.match(/secrets\.([A-Z_]+)/g)).toEqual(["secrets.DEV_PUSH_TOKEN", "secrets.WATCH_REPORT_SECRET"]);
            expect(steps.filter(st => JSON.stringify(st).includes("DEV_PUSH_TOKEN")).map(st => st.name)).toEqual(["Check out"]);
        });
        it("a new FAIL starts a compat candidate", () => {
            expect(steps.find(s => s.id === "compat")!.run).toContain("gh workflow run compat-candidate.yml -f reason=boot-fail");
        });
        it("a FAIL the relay took ends green (no step fails on purpose); a dry run tells nobody and keeps the memory", () => {
            expect(steps.map(s => s.name)).not.toContain("Fail the run for a new FAIL");
            expect(on.workflow_dispatch.inputs.dry_run.type).toBe("boolean");
            expect(wf.jobs.boot.env.DRY_RUN).toBe("${{ inputs.dry_run == true }}");
            expect(steps.find(s => s.id === "compat")!.if).toContain("env.DRY_RUN != 'true'");
            expect(steps.find(s => s.name === "Tell the relay")!.if).toContain("env.DRY_RUN != 'true'");
            expect(steps.find(s => s.name?.startsWith("Keep the memory"))!.run).toContain('[ "$DRY_RUN" = true ]');
            // The relay step itself still fails when the relay cannot be told.
            expect(steps.find(s => s.name === "Tell the relay")!["continue-on-error"]).toBeUndefined();
        });
        it("pins actions and keeps inputs out of scripts", () => { pinned(steps); noInputsInRun(steps); });
    });

    describe("patch-check.yml starts the live boot check and the candidate", () => {
        const { wf } = load("patch-check.yml");
        const steps = wf.jobs.check.steps as Array<Record<string, any>>;
        it("a relay-started run boots its channels (the daily run does not: live-boot has its own)", () => {
            const s = steps.find(x => x.name === "Boot check the live Subline on these channels")!;
            expect(s.if).toContain("github.event_name == 'workflow_dispatch'");
            expect(s.run).toContain("gh workflow run live-boot.yml");
            expect(s.env.MAX_LIVE_BOOT).toBe("8");
        });
        it("a new live failure on any channel starts a compat candidate", () => {
            const s = steps.find(x => x.name === "Start a Vencord update candidate for a new live failure")!;
            expect(s.if).toContain("steps.report.outputs.state == 'new'");
            expect(s.run).toContain('targets --dir patch-check --channels "$CHANNELS" --any-channel | grep -qx live');
        });
    });

    describe("compat-candidate.yml", () => {
        const { source, wf } = load("compat-candidate.yml");
        const on = wf.on ?? wf[true as any];
        const steps = wf.jobs.candidate.steps as Array<Record<string, any>>;
        const step = (id: string) => steps.find(s => s.id === id)!;
        it("only when started, capped at 3 a UTC day, one at a time", () => {
            expect(Object.keys(on)).toEqual(["workflow_dispatch"]);
            // Never an ordinary Vencord release (owner rule 2026-11-07): only a live failure or an urgent fix.
            expect(on.workflow_dispatch.inputs.reason.options).toEqual(["boot-fail", "patch-fail", "vencord-urgent", "manual", "drill"]);
            // The weekly rewrite drill is always a dry run, and its failure is a pipeline row (no mail).
            expect(wf.jobs.candidate.env.DRY_RUN).toBe("${{ inputs.dry_run || inputs.reason == 'drill' }}");
            const relay = steps.find(s => s.name === "Tell the relay")!;
            expect(relay.if).toContain("(env.DRY_RUN != 'true' || inputs.reason == 'drill')");
            expect(relay.run).toContain('--track pipeline --id "drill-compat-');
            expect(wf.env.MAX_RUNS).toBe("3");
            expect(wf.concurrency).toEqual({ group: "compat-candidate", "cancel-in-progress": false });
        });
        it("never builds a tag older than the live pin (a Vencord commit after the newest tag, 2026-11-20)", () => {
            const v = String(step("vencord").run);
            const compare = v.indexOf('gh api "repos/Vendicated/Vencord/compare/$commit...$fromc" --jq .status');
            expect(compare).toBeGreaterThan(v.indexOf('fromc=$(node -p'));
            // Could not compare: the step fails (a result, no candidate), never a guess.
            expect(v.slice(compare)).toMatch(/^[^\n]*\\\n\s*\|\| \{ echo "why=GitHub could not compare[^\n]*exit 1; \}/);
            // Only "behind" (the live pin is an ancestor of the tag) goes on; ahead, identical, diverged: nothing.
            expect(v).toMatch(/if \[ "\$rel" != behind \]; then\n\s*echo "nothing=[^\n]*" >> "\$GITHUB_OUTPUT"; exit 0\n\s*fi/);
            expect(compare).toBeLessThan(v.indexOf("gh release list"));
            expect(String(step("commits").if)).toContain("steps.vencord.outputs.nothing == ''");
        });
        it("a Vencord main commit (an urgent fix no tag has, 0.2.12 on a846785): on main, its own version, the same gates", () => {
            expect(on.workflow_dispatch.inputs.vencord_commit).toMatchObject({ type: "string", default: "" });
            expect(wf.jobs.candidate.env.WANT_COMMIT).toBe("${{ inputs.vencord_commit }}");
            // The run's title names the commit: vencord-watch.yml starts it once per live release and commit.
            expect(wf["run-name"]).toContain("inputs.vencord_commit && format('main {0}', inputs.vencord_commit) || inputs.vencord_tag");
            const v = String(step("vencord").run);
            const at = v.indexOf('if [ -n "$WANT_COMMIT" ]; then');
            const body = v.slice(at, v.indexOf("else", at));
            expect(body).toContain('[ -z "$WANT_TAG" ] || { echo "why=Both a Vencord tag and a Vencord commit were given."');
            expect(body).toContain("grep -Eq '^[0-9a-f]{40}$'");
            expect(body).toContain('gh api "repos/Vendicated/Vencord/compare/$WANT_COMMIT...main" --jq .status');
            expect(body).toMatch(/case "\$onmain" in ahead\|identical\) ;; \*\) echo "why=[^"]*" >> "\$GITHUB_OUTPUT"; exit 1 ;; esac/);
            expect(body).toContain('contents/package.json?ref=$WANT_COMMIT');
            // Then the same path as a tag: newer than the live pin, not waiting already, every gate.
            expect(at).toBeLessThan(v.indexOf('gh api "repos/Vendicated/Vencord/compare/$commit...$fromc" --jq .status'));
            expect(String(step("commits").run)).toContain('-m "Compat: Vencord $FROM -> $LABEL ($how)"');
            expect(String(step("commits").run)).toContain('pin --file installer/vencord.pin.json --version "$TO" --commit "$COMMIT"');
        });
        it("the fix commit: the pin, and the live Vencord fixes the new Vencord already has skipped by main's fit-rewrites (row 31), nothing else", () => {
            const c = step("commits").run as string;
            const fix = c.slice(0, c.indexOf("Compat: Vencord"));
            expect(fix).toContain('git add installer/vencord.pin.json installer/scripts/vencordRewrites.mjs\n');
            // The rewrites are changed by main's trusted script alone, against the new Vencord's untouched source, with main's proofs.
            expect(fix).toContain('node "$TRUSTED/scripts/compat.mjs" fit-rewrites --rewrites installer/scripts/vencordRewrites.mjs --main-rewrites "$TRUSTED/installer/scripts/vencordRewrites.mjs"');
            expect(fix).toContain('git -C "$VS" fetch --quiet --depth 1');
            const keep = steps.find(st => st.name === "Keep main's scripts apart from the code being built")!.run as string;
            expect(keep).toContain('cp installer/scripts/vencordRewrites.mjs "$T/installer/scripts/vencordRewrites.mjs"');
            expect(fix.match(/compat\.mjs" fit-rewrites/g)).toHaveLength(1); // one call, with --write
        });
        it("the base is the live release (never main's code), the fix commit is the pin only", () => {
            expect(step("base").run).toContain('patchCheckReport.mjs" --live pf');
            const c = step("commits").run as string;
            expect(c).toContain('git worktree add --quiet --detach "$N" "$BASE"');
            expect(c.indexOf("git add installer/vencord.pin.json")).toBeLessThan(c.indexOf("compat.mjs\" bump"));
            expect(c.slice(0, c.indexOf("Compat: Vencord"))).not.toMatch(/git add (?!installer\/vencord\.pin\.json)/);
        });
        it("the same behavioural gate as a patch fix: patchFixGate compat against the live release built as it is, on the 3 channels' bundles, from main's trusted copy; the boot check translates", () => {
            const r = step("patches").run as string;
            expect(r).toContain('node --max-old-space-size=6144 "$TRUSTED/scripts/patchFixGate.mjs" compat --base-vencord "$B/installer/build/vencord" --head-vencord "$N/installer/build/vencord"');
            for (const ch of ["stable", "ptb", "canary"]) expect(r).toContain(`--bundle "${ch}=$RUNNER_TEMP/b/${ch}"`);
            // $B: the live release, built as it is (live_builds).
            expect(r.indexOf("live_builds buildMod.mjs")).toBeLessThan(r.indexOf('B="$RUNNER_TEMP/base"'));
            const helpers = steps.find(st => st.name === "Keep main's scripts apart from the code being built")!.run as string;
            expect(helpers).toContain('git worktree add --quiet --detach "$RUNNER_TEMP/base" "$BASE"');
            expect(r.indexOf("patchFixGate.mjs\" compat")).toBeLessThan(r.indexOf("modRelease.mjs"));
            expect(step("boot").run).toContain('--translate "${relay[@]}"');
        });
        it("a boot that only could not be checked (Discord down, the real relay down) is a pipeline row, never a compat failure mail", () => {
            const b = step("boot").run as string;
            expect(b).toContain('[ "$code" = 1 ] && failed="$failed $name"');
            expect(b).toContain('[ -z "$failed" ] || fix "');
            expect(b.indexOf('[ -z "$failed" ] || fix')).toBeLessThan(b.indexOf('[ -z "$bad" ] || stop'));
            const relay = steps.find(s => s.name === "Tell the relay")!;
            expect(relay.run).toContain('[ "$OUTCOME" = pipeline ] && [ "$REASON" != boot-fail ] && { track=pipeline;');
            expect(relay.run).toContain('--track "$track"');
        });
        it("checks everything before the draft: patches on 3 channels, boot with the built zip on 3, tests, release gate", () => {
            const order = steps.map(s => s.id);
            for (const id of ["patches", "boot", "tests", "release_gate"]) expect(order.indexOf(id)).toBeLessThan(order.indexOf("draft"));
            expect(step("patches").run).toContain("for ch in stable ptb canary");
            expect(step("boot").run).toContain('unzip -q "$RUNNER_TEMP/draft/subline-chromium-$V.zip"');
            expect(step("boot").run).toContain("for ch in stable ptb canary");
            expect(step("tests").run).toContain("vitest run");
        });
        it("makes nothing public; a dry run makes nothing at all", () => {
            expect(source).not.toContain("PUBLISH_TOKEN");
            expect(source).not.toMatch(/subline-page\/(subline|vctranslate)(?!-ci\b|\/releases\/latest\/download\/subline-release\.json)/);
            expect(step("draft").run).toContain('gh release create "fix-$id" --draft');
            expect(step("draft").if).toContain("env.DRY_RUN != 'true'");
            expect(steps.find(s => s.name === "Tell the relay")!.if).toContain("env.DRY_RUN != 'true'");
        });
        it("the relay secret to the relay step only, the push token to the draft step only; actions pinned; inputs never in scripts", () => {
            expect(secretSteps(steps, "WATCH_REPORT_SECRET")).toEqual(["Tell the relay"]);
            // DEV_PUSH_TOKEN (2026-11-08): GitHub refuses the run's own token a branch whose workflow files differ from main.
            // Since 2026-12-11 the run is in the public CI repo: the same token checks out the dev repo, reads its drafts
            // and tag names (vencord, commits) and pushes the branch and the draft there (draft).
            expect(steps.filter(st => JSON.stringify(st).includes("DEV_PUSH_TOKEN")).map(st => st.id ?? st.name)).toEqual(["Check out main (the trusted scripts)", "vencord", "commits", "save", "draft"]);
            expect(new Set(source.match(/secrets\.([A-Z_]+)/g))).toEqual(new Set(["secrets.WATCH_REPORT_SECRET", "secrets.DEV_PUSH_TOKEN", "secrets.SUBLINE_CI_INSTALL", "secrets.SUBLINE_CI_CODE", "secrets.CLAUDE_CODE_OAUTH_TOKEN"]));
            // Claude runs in the repair job, which holds no other secret but the checkout's; the checks run in the other job.
            const repair = wf.jobs.repair.steps as Array<Record<string, any>>;
            expect(repair.filter(st => JSON.stringify(st).includes("CLAUDE_CODE_OAUTH_TOKEN")).map(st => st.id)).toEqual(["agent"]);
            expect(repair.filter(st => JSON.stringify(st).includes("DEV_PUSH_TOKEN")).map(st => st.name)).toEqual(["Check out main (the trusted scripts)"]);
            expect(JSON.stringify(steps)).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
            pinned(repair); noInputsInRun(repair);
            // The CI relay credential (bootCheck.mjs THE REAL RELAY) reaches the boot step only, as env.
            expect(secretSteps(steps, "SUBLINE_CI_INSTALL")).toEqual([step("boot").name]);
            expect(secretSteps(steps, "SUBLINE_CI_CODE")).toEqual([step("boot").name]);
            expect(step("boot").run).toContain('--translate "${relay[@]}"');
            pinned(steps); noInputsInRun(steps);
        });
        it("a failed check is a result: it may fail without failing the run, and every later check is skipped", () => {
            const checks = ["cap", "base", "vencord", "repair", "commits", "patches", "boot", "tests", "release_gate", "save", "draft"];
            for (const id of checks) expect(step(id)["continue-on-error"], id).toBe(true);
            for (const id of checks.slice(1)) expect(String(step(id).if), id).toContain("!contains(steps.*.outcome, 'failure')");
            const relay = steps.find(s => s.name === "Tell the relay")!;
            expect(relay["continue-on-error"]).toBeUndefined();
            expect(step("decide").env.OK).toBe("${{ job.status == 'success' && !contains(steps.*.outcome, 'failure') }}");
            // One event per live version, Vencord tag (or main commit) and failing step: never per run.
            // A pipeline row has another id: the relay takes an id once, so a row must never hide the mail.
            expect(relay.run).toContain('id="compat-$name-$BASE_VERSION-v$TO_ID-$FAILED_AT"');
            expect(relay.run).toContain("track=compat; name=failed;");
            expect(relay.run).toContain("track=pipeline; name=pipeline;");
            expect(relay.env.TO_ID).toBe("${{ steps.vencord.outputs.toid }}");
            expect(relay.run).not.toContain("compat-failed-$GITHUB_RUN_ID");
            // A run by hand and a dry run mail no failure.
            expect(relay.run).toContain('[ "$REASON" != manual ]');
            expect(steps.find(s => s.name === "The verdict (the job summary)")!.if).toBe("always()");
        });
    });

    describe("patch-fix-publish.yml: everywhere at once, gated", () => {
        const { wf } = load("patch-fix-publish.yml");
        const steps = wf.jobs.publish.steps as Array<Record<string, any>>;
        const order = steps.map(s => s.name);
        it("boots the add-on that ships and runs the release gate before anything public", () => {
            expect(order.indexOf("Boot Discord with the add-on that ships")).toBeLessThan(order.indexOf("Publish"));
            expect(order.indexOf("Release gate (feed version = add-on version = build id)")).toBeLessThan(order.indexOf("Publish"));
            expect(steps.find(s => s.id === "release_gate")!.run).toContain("scripts/compat.mjs release-gate");
        });
        it("the compat track: the fix commit is the pin and rewrites only; anything but the pin and the proven machine block (made again here) needs a passed real Discord update; patches pass on all channels", () => {
            const g = steps.find(s => s.id === "gates")!.run as string;
            expect(g).toContain('if [ "$changed" = "installer/scripts/vencordRewrites.mjs installer/vencord.pin.json" ]; then');
            const files = g.indexOf('node scripts/compatRepair.mjs files --repo . --base "$BASE" --head "$FIX"');
            expect(files).toBeGreaterThan(-1);
            expect(files).toBeLessThan(g.indexOf("buildMod.mjs"));
            expect(g).toMatch(/if \[ -z "\$proven" \]; then\n[^\n]*\n\s*out=\$\(node scripts\/releaseGateFirstStart\.mjs --ref "\$RELEASE" 2>&1\) \|\| \{[^\n]*exit 1; \}/);
            // Made again from the BASE's file, with main's rewrites, on the FIX's pin, and compared byte for byte.
            expect(g).toContain('git show "$BASE:installer/scripts/vencordRewrites.mjs" > "$FR/vencordRewrites.mjs"');
            expect(g).toContain('git show "$FIX:installer/vencord.pin.json" > "$FR/pin.json"');
            expect(g).toContain('node scripts/compat.mjs fit-rewrites --rewrites "$FR/vencordRewrites.mjs" --main-rewrites installer/scripts/vencordRewrites.mjs');
            expect(g).toContain('git show "$FIX:installer/scripts/vencordRewrites.mjs" | cmp -s - "$FR/vencordRewrites.mjs"');
            expect(g).toContain("installer/scripts/webManifest.mjs");
            expect(g).toContain("subline-chromium-$VERSION.zip");
        });
        it("the compat track runs the compat behavioural gate again on Discord's code of now", () => {
            const g = steps.find(s => s.id === "gates")!.run as string;
            const compat = g.slice(g.indexOf('if [ "$TRACK" = compat ]'), g.indexOf("exit 0"));
            expect(compat).toContain("node --max-old-space-size=6144 scripts/patchFixGate.mjs compat");
            expect(compat).toContain('--base-vencord "$RUNNER_TEMP/old/installer/build/vencord" --head-vencord "$RUNNER_TEMP/new/installer/build/vencord"');
        });
        it("a check that fails may not fail the run, and nothing public runs after it", () => {
            const checks = ["draft", "live", "gates", "boot", "release_gate", "publish"];
            for (const id of checks) expect(steps.find(s => s.id === id)!["continue-on-error"], id).toBe(true);
            const pub = String(steps.find(s => s.id === "publish")!.if);
            for (const id of checks.slice(0, -1)) expect(pub, id).toContain(`steps.${id}.outcome == 'success'`);
            expect(String(steps.find(s => s.id === "cws")!.if)).toContain("steps.publish.outcome == 'success'");
            for (const n of ["main gets the fix, and its version follows (its next release must be higher)", "Tidy up and check again"]) expect(String(steps.find(s => s.name === n)!.if), n).toContain("steps.publish.outcome == 'success'");
            expect(steps.find(s => s.name === "Tell the relay")!["continue-on-error"]).toBeUndefined();
        });
        it("the store after the feed, its secrets in its step only, and it never fails the run", () => {
            expect(order.indexOf("Chrome Web Store (the same add-on zip, after the feed)")).toBeGreaterThan(order.indexOf("Publish"));
            for (const k of ["CWS_CLIENT_ID", "CWS_CLIENT_SECRET", "CWS_REFRESH_TOKEN", "CWS_PUBLISHER_ID"]) expect(secretSteps(steps, k)).toEqual(["Chrome Web Store (the same add-on zip, after the feed)"]);
            expect(steps.find(s => s.id === "cws")!.run).toContain("|| echo");
        });
        it("the published mail says where it went, store state and the downloads note", () => {
            const r = steps.find(s => s.name === "Tell the relay")!.run as string;
            expect(r).toContain('--track "$TRACK"');
            expect(r).toContain("New downloads still carry the old mod until the next full release.");
            expect(r).toContain("${CWS_LINE:-");
        });
    });
});
