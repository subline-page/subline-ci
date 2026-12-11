#!/usr/bin/env node
/**
 * Boot GUARD check on the real DESKTOP app (Discord for Linux, under Xvfb on
 * GitHub). Same proof as bootGuardCheck.mjs, through the desktop path: the
 * stub loads our mod's patcher.js, Vencord's preload runs renderer.js (with
 * the guard, bootGuard.mjs guardDesktopBoot) in Discord's page.
 *
 *   good run    the mod as built: Discord renders with Vencord; no trip, no reload.
 *   broken run  the same mod, renderer.js with the sabotage (bootGuardCheck.mjs
 *               breakBundle): Discord stays blank. Expected: ONE reload, then
 *               Discord renders WITHOUT Vencord with the pause notice; the
 *               stored trip names this version; the plugin's main-process
 *               helper sends the report (caught by the workflow's local relay
 *               stand-in: relay.subline.page points to 127.0.0.1 there, so
 *               nothing reaches the real relay); then no second reload.
 *
 * Usage: node desktopGuardCheck.mjs --discord <installed app dir, holds resources/> --bin <its binary> --mod <built mod dir> --caught <jsonl file> [--json out.json]
 * Verdict (exit code): pass 0, fail 1, inconclusive 2 (Discord did not
 * render even without the mod), check broken 3. Discord must be closed.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { breakBundle, look } from "./bootGuardCheck.mjs";

const arg = name => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : undefined; };
const discord = arg("discord") && resolve(arg("discord"));
const bin = arg("bin") && resolve(arg("bin"));
const mod = arg("mod") && resolve(arg("mod"));
const caughtFile = arg("caught") && resolve(arg("caught"));
const jsonOut = arg("json");
const shots = arg("shots") && resolve(arg("shots"));
if (!discord || !bin || !mod || !caughtFile) { console.error("usage: desktopGuardCheck.mjs --discord <dir> --bin <binary> --mod <dir> --caught <file> [--json out]"); process.exit(64); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, every = 1_000) {
    const end = Date.now() + ms;
    for (; ;) {
        const v = await fn().catch(() => null);
        if (v) return v;
        if (Date.now() > end) return null;
        await sleep(every);
    }
}

const renderer = readFileSync(join(mod, "renderer.js"), "utf8");
const version = /\(window,"(\d+\.\d+\.\d+)",\{"key"/.exec(renderer)?.[1] ?? null;
const RES = join(discord, "resources");
const PORT = 9333;
const USER_DATA = join(homedir(), ".config", "discord");
/** Discord's processes only: their command line STARTS with the app's folder (this script's own "--discord <dir>" does not). */
const DISCORD_PROCS = "^" + (discord + "/").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Our stub in front of Discord's archive, as the installer sets it (here as resources/app/, which Electron loads before app.asar). */
function point(at) {
    if (existsSync(join(RES, "app.asar")) && !existsSync(join(RES, "_app.asar"))) renameSync(join(RES, "app.asar"), join(RES, "_app.asar"));
    rmSync(join(RES, "app"), { recursive: true, force: true });
    if (at === null) {
        // Control: Discord exactly as shipped.
        renameSync(join(RES, "_app.asar"), join(RES, "app.asar"));
        return;
    }
    mkdirSync(join(RES, "app"));
    writeFileSync(join(RES, "app", "index.js"), `require(${JSON.stringify(join(at, "patcher.js"))})`);
    writeFileSync(join(RES, "app", "package.json"), "{\n\t\"name\": \"discord\",\n\t\"main\": \"index.js\"\n}");
}

/** Start Discord, attach to its main window. Fresh page storage each time (modules stay). */
async function start(puppeteer) {
    spawnSync("pkill", ["-9", "-f", DISCORD_PROCS]);
    rmSync(join(USER_DATA, "Local Storage"), { recursive: true, force: true });
    const proc = spawn(bin, ["--no-sandbox", "--disable-gpu", `--remote-debugging-port=${PORT}`], {
        env: { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
    });
    let stderr = "";
    proc.stderr.on("data", d => { stderr = (stderr + d).slice(-4_000); });
    const browser = await until(() => puppeteer.connect({ browserURL: `http://127.0.0.1:${PORT}`, defaultViewport: null }), 180_000, 2_000);
    if (!browser) { stop(proc); throw new Error(`Discord opened no debugging port in 3 minutes. Its last output: ${stderr.slice(-600)}`); }
    const asPage = t => (t.type() === "page" ? t.page() : t.asPage()).catch(() => null);
    const page = await until(async () => {
        for (const t of browser.targets()) {
            if (!/^https:\/\/(\w+\.)?discord\.com\//.test(t.url())) continue;
            const p = await asPage(t);
            if (p) return p;
        }
        return null;
    }, 240_000, 2_000);
    if (!page) {
        const seen = browser.targets().map(t => `${t.type()} ${t.url().slice(0, 120)}`);
        if (shots) {
            let i = 0;
            for (const t of browser.targets()) {
                const p = await asPage(t);
                if (p) await p.screenshot({ path: join(shots, `no-main-window-${i++}.png`) }).catch(() => { });
            }
        }
        stop(proc, browser);
        throw new Error(`Discord opened no main window in 4 minutes. Windows: ${seen.join(" | ") || "none"}. Its last output: ${stderr.slice(-600)}`);
    }
    return { proc, browser, page };
}
function stop(proc, browser) {
    try { browser?.disconnect(); } catch { /* gone */ }
    try { process.kill(-proc.pid, "SIGKILL"); } catch { /* gone */ }
    // Discord's updater may have relaunched itself outside our process group.
    spawnSync("pkill", ["-9", "-f", DISCORD_PROCS]);
}

const caught = () => existsSync(caughtFile)
    ? readFileSync(caughtFile, "utf8").split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];

const steps = [];
const step = (ok, what) => { steps.push({ ok, what }); console.log(`${ok ? "ok  " : "FAIL"} ${what}`); return ok; };
let verdict = "pass", why = "The guard left a good mod alone and turned a blank desktop Discord into a working one without Subline.";
const done = (v, w) => { verdict = v; why = w; };

async function control(puppeteer) {
    point(null);
    let d;
    try {
        d = await start(puppeteer);
        return !!(await until(async () => (await look(d.page)).rendered, 90_000));
    } catch { return false; } finally { if (d) stop(d.proc, d.browser); await sleep(3_000); }
}

async function main() {
    if (!version) { done("check-broken", "renderer.js carries no boot guard version: is this a guarded mod?"); return; }
    const { default: puppeteer } = await import("puppeteer");
    const broken = mkdtempSync(join(tmpdir(), "subline-broken-mod-"));
    cpSync(mod, broken, { recursive: true });
    writeFileSync(join(broken, "renderer.js"), breakBundle(renderer));

    // Good run.
    point(mod);
    {
        const g = await start(puppeteer);
        try {
            const r = await until(async () => { const s = await look(g.page); return s.rendered ? s : null; }, 120_000);
            if (!r) {
                stop(g.proc, g.browser);
                if (!(await control(puppeteer))) { done("inconclusive", "Desktop Discord did not render even without the mod."); return; }
                step(false, "good mod: Discord rendered"); done("fail", "Desktop Discord did not render with the GOOD mod."); return;
            }
            await sleep(35_000);
            const s = await look(g.page);
            step(s.vencord === true, "good mod: Vencord running");
            step(s.origin === r.origin, "good mod: no reload");
            step(!s.rec?.bad, `good mod: no trip stored (${JSON.stringify(s.rec)})`);
            step(s.rendered === true, "good mod: Discord still rendered after the guard's wait");
        } finally { stop(g.proc, g.browser); await sleep(3_000); }
    }

    // Broken run.
    point(broken);
    const b = await start(puppeteer);
    try {
        await sleep(3_000);
        const first = await look(b.page);
        console.log("first look:", JSON.stringify(first));
        if (first.rendered || first.mount) { done("check-broken", `The sabotage did not blank Discord (${JSON.stringify(first)}).`); return; }
        step(first.vencord === true, "broken mod: Vencord started on the first load");
        const t0 = Date.now();
        const after = await until(async () => { const s = await look(b.page); return s.origin && s.origin !== first.origin ? s : null; }, 90_000);
        if (!step(!!after, `broken mod: the guard reloaded the window (after ${Math.round((Date.now() - t0) / 1000)} s more; visibility ${first.visibility})`)) {
            done("fail", "Desktop Discord stayed blank and the guard did NOT reload it."); return;
        }
        const r = await until(async () => { const s = await look(b.page); return s.rendered ? s : null; }, 90_000);
        if (!r) { step(false, "after the reload: Discord rendered"); done("fail", "After the guard's reload desktop Discord did NOT render."); return; }
        step(true, "after the reload: Discord rendered");
        step(r.vencord === false, "after the reload: Vencord not started");
        step(r.notice === true, "after the reload: the pause notice is on the page");
        const bad = r.rec?.bad;
        step(!!bad && bad.v === version && /^[0-9a-f]{16}$/.test(String(bad.id)) && r.rec.trips === 1, `stored trip names ${version} (${JSON.stringify(r.rec)})`);
        const rep = await until(async () => caught().find(c => c.url === "/v1/patch-health" && String(c.body).includes("guard:bootGuard")), 40_000);
        if (step(!!rep, `report sent by the main process (relay calls caught: ${caught().map(c => c.url).join(", ") || "none"})`)) {
            let body = null;
            try { body = JSON.parse(rep.body); } catch { /* checked below */ }
            step(body?.plugin === version && body?.build === bad?.id && body?.failed?.[0]?.find === "guard:bootGuard" && /^free_[0-9a-f]{32}$/.test(String(rep.install)), `report names ${version} and its build, with an install id (${String(rep.body).slice(0, 300)})`);
            step(!!(await until(async () => (await look(b.page)).rec?.report === false, 15_000)), "the report is marked sent");
        }
        await sleep(30_000);
        const last = await look(b.page);
        step(last.origin === r.origin, "no second reload");
        step(last.rendered === true, "Discord still rendered at the end");
    } finally { stop(b.proc, b.browser); }
}

try {
    await main();
} catch (e) {
    done("check-broken", `The check itself broke: ${String(e?.message ?? e).slice(0, 500)}`);
}
if (verdict === "pass" && steps.some(s => !s.ok)) done("fail", steps.filter(s => !s.ok).map(s => s.what).join("; "));
const report = { app: "desktop-linux", version, verdict, why, steps };
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
console.log(`desktop boot guard ${version ?? "?"}: ${verdict.toUpperCase()} — ${why}`);
process.exit({ pass: 0, fail: 1, inconclusive: 2 }[verdict] ?? 3);
