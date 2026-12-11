#!/usr/bin/env node
/**
 * Boot GUARD check: proves the add-on's boot guard (installer/scripts/
 * bootGuard.mjs) on Discord's real page, in Chrome for Testing.
 *
 *   good run    the add-on as built. Discord renders with Vencord; the guard
 *               stores no trip and never reloads (waits past the guard's 20 s).
 *   Subline-caused blank  the same add-on with a sabotage at the start of
 *               Vencord's path (breakBundle: it removes #app-mount before
 *               Discord's scripts run, so Discord stays blank, as on
 *               2026-11-07). Expected (the guard's evidence steps, owner rule
 *               2026-11-14): one reload WITH Subline (still blank), one reload
 *               WITHOUT it; Discord then renders, the pause notice shows, the
 *               stored trip names this add-on version, and the add-on's report
 *               goes to the relay's patch-health URL (caught in the browser and
 *               answered there, never sent: the relay host is also mapped to
 *               127.0.0.1, so no test mail can reach the owner); no third reload.
 *   Discord blank without Subline too  the GOOD add-on, with Discord's own page
 *               made blank on every load by the browser (the same sabotage,
 *               put in by puppeteer). Expected: the same two reloads, then
 *               "not Subline": nothing held, no report, no third reload, and
 *               once Discord works again the next load runs Subline.
 *
 * Verdict (exit code): pass 0, fail 1, inconclusive 2 (Discord did not render
 * even without the add-on), check broken 3 (the sabotage did not take).
 *
 * Usage: node scripts/bootGuardCheck.mjs --addon <unpacked dir> --channel stable|ptb|canary [--json out.json]
 * Needs: puppeteer (Chrome for Testing).
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const GUARD_KEY = "subline:bootGuard";
export const PAUSE_TEXT = "Subline could not start";
/** Where Vencord's own path starts: the add-on bundle (vencordRewrites.mjs guardSecondVencord) and the desktop renderer.js (bootGuard.mjs guardDesktopBoot). */
export const SABOTAGE_ANCHOR = "else{var Vencord=";
/** Removes #app-mount as soon as the parser makes it: Discord's scripts then find no root and the page stays blank. */
export const SABOTAGE = "new MutationObserver(function(_,o){var m=document.getElementById(\"app-mount\");if(m){m.remove();o.disconnect()}}).observe(document,{childList:!0,subtree:!0});";

/** The built bundle with the sabotage in Vencord's path only (a skipped Vencord skips it too). */
export function breakBundle(src) {
    const n = src.split(SABOTAGE_ANCHOR).length - 1;
    if (n !== 1) throw new Error(`breakBundle: "${SABOTAGE_ANCHOR}" is in the bundle ${n} times, not once`);
    const i = src.indexOf(SABOTAGE_ANCHOR) + "else{".length;
    return src.slice(0, i) + SABOTAGE + src.slice(i);
}

/** What the page shows now (reads localStorage through a fresh frame: Discord removes window.localStorage). */
export const look = page => page.evaluate((key, pause) => {
    const m = document.getElementById("app-mount");
    let ls = null;
    try { ls = window.localStorage ?? null; } catch { ls = null; }
    let rec = null, f = null;
    try {
        if (!ls) { f = document.createElement("iframe"); f.style.display = "none"; document.documentElement.append(f); ls = f.contentWindow.localStorage; }
        const raw = ls.getItem(key);
        rec = raw ? JSON.parse(raw) : null;
    } catch (e) { rec = { readError: String(e?.message ?? e) }; } finally { f?.remove(); }
    return {
        rendered: !!m && m.querySelectorAll("input, button, nav, [role=button]").length > 0,
        mount: !!m,
        vencord: !!globalThis.Vencord,
        notice: [...document.querySelectorAll("[role=alert]")].some(d => (d.textContent ?? "").includes(pause)),
        visibility: document.visibilityState,
        origin: performance.timeOrigin,
        rec,
    };
}, GUARD_KEY, PAUSE_TEXT).catch(e => ({ evalError: String(e?.message ?? e) }));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const RENDER_MS = 45_000;
const RELOAD_MS = 75_000;   // the guard waits 20 s of visible time after each load
const REPORT_MS = 30_000;   // content.js reports 5 s after load
const STAY_MS = 30_000;     // after the reload: no second one
const GOOD_STAY_MS = 35_000;

async function main() {
    const arg = name => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : undefined; };
    const addon = arg("addon") && resolve(arg("addon"));
    const channel = arg("channel") ?? "stable";
    const jsonOut = arg("json");
    const HOST = { stable: "discord.com", ptb: "ptb.discord.com", canary: "canary.discord.com" }[channel];
    if (!addon || !HOST) { console.error("usage: bootGuardCheck.mjs --addon <dir> --channel stable|ptb|canary [--json out]"); return 64; }
    const version = JSON.parse(readFileSync(join(addon, "manifest.json"), "utf8")).version;
    const { default: puppeteer } = await import("puppeteer");

    const broken = mkdtempSync(join(tmpdir(), "subline-broken-"));
    cpSync(addon, broken, { recursive: true });
    const bundlePath = join(broken, "dist", "Vencord.js");
    writeFileSync(bundlePath, breakBundle(readFileSync(bundlePath, "utf8")));

    /** A fresh browser (fresh profile); relay calls are caught in the add-on's worker and never leave. */
    async function launch(dir) {
        const browser = await puppeteer.launch({
            headless: true,
            pipe: true,
            enableExtensions: dir ? [dir] : false,
            args: ["--no-sandbox", "--disable-dev-shm-usage", "--lang=en-US", "--host-resolver-rules=MAP relay.subline.page 127.0.0.1"],
        });
        const caught = [];
        const hooked = new Set();
        const hook = async t => {
            if (t.type() !== "service_worker" || !t.url().startsWith("chrome-extension://") || hooked.has(t)) return;
            hooked.add(t);
            try {
                const s = await t.createCDPSession();
                s.on("Fetch.requestPaused", ev => {
                    caught.push({ url: ev.request.url, method: ev.request.method, body: ev.request.postData ?? "" });
                    s.send("Fetch.fulfillRequest", { requestId: ev.requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "application/json" }], body: Buffer.from("{\"ok\":true}").toString("base64") }).catch(() => { });
                });
                await s.send("Fetch.enable", { patterns: [{ urlPattern: "https://relay.subline.page/*" }] });
            } catch (e) {
                console.warn("could not watch the add-on worker:", String(e?.message ?? e));
            }
        };
        browser.on("targetcreated", hook);
        browser.on("targetchanged", hook);
        for (const t of browser.targets()) await hook(t);
        const page = await browser.newPage();
        let loads = 0;
        page.on("load", () => { loads += 1; });
        return { browser, page, caught, loads: () => loads };
    }


    async function until(fn, ms, every = 500) {
        const end = Date.now() + ms;
        for (; ;) {
            const v = await fn().catch(() => null);
            if (v) return v;
            if (Date.now() > end) return null;
            await sleep(every);
        }
    }

    const steps = [];
    const step = (ok, what) => { steps.push({ ok, what }); console.log(`${ok ? "ok  " : "FAIL"} ${what}`); return ok; };

    // 1. Control: Discord renders without the add-on (else nothing here says anything).
    async function control() {
        const c = await launch(null);
        try {
            await c.page.goto(`https://${HOST}/login`, { waitUntil: "domcontentloaded", timeout: 60_000 });
            return !!(await until(async () => (await look(c.page)).rendered, RENDER_MS));
        } catch { return false; } finally { await c.browser.close().catch(() => { }); }
    }

    let verdict = "pass", why = "The guard left a good add-on alone; a Subline-caused blank got one reload with Subline, one without, then Discord worked without Subline (held, notice, report); a blank Discord without Subline too was called not Subline (nothing held, no report) and the next load ran Subline.";
    const done = (v, w) => { verdict = v; why = w; };

    // 2. Good run: no trip, no reload.
    {
        const g = await launch(addon);
        try {
            await g.page.goto(`https://${HOST}/login`, { waitUntil: "domcontentloaded", timeout: 60_000 });
            const r = await until(async () => { const s = await look(g.page); return s.rendered ? s : null; }, RENDER_MS);
            if (!r) {
                if (!(await control())) { done("inconclusive", "Discord did not render even without the add-on."); }
                else { step(false, "good add-on: Discord rendered"); done("fail", "Discord did not render with the GOOD add-on (a boot check matter, not the guard)."); }
            } else {
                await sleep(GOOD_STAY_MS);
                const s = await look(g.page);
                step(s.vencord === true, "good add-on: Vencord running");
                step(g.loads() === 1, `good add-on: no reload (loads: ${g.loads()})`);
                step(!s.rec?.bad && !s.rec?.step, `good add-on: no trip and no step stored (${JSON.stringify(s.rec)})`);
                step(s.rendered === true, "good add-on: Discord still rendered after the guard's wait");
            }
        } finally { await g.browser.close().catch(() => { }); }
    }

    // 3 and 4: a blank start. The guard's evidence steps (bootGuard.mjs): the
    // page is reloaded once WITH Subline, then once WITHOUT it.
    //   "subline": the add-on's bundle blanks Discord (breakBundle). Without
    //              Subline Discord draws: held, the pause notice, the report.
    //   "discord": Discord's own page is blank on every load (the same
    //              sabotage, put in by the browser, not by the add-on). Not
    //              Subline: no hold, no report, and the next load runs Subline.
    async function blankRun(kind) {
        const tag = kind === "subline" ? "Subline-caused blank" : "Discord blank without Subline too";
        const b = await launch(kind === "subline" ? broken : addon);
        try {
            let sabotage = null;
            if (kind === "discord") sabotage = await b.page.evaluateOnNewDocument(SABOTAGE);
            const t0 = Date.now();
            await b.page.goto(`https://${HOST}/login`, { waitUntil: "domcontentloaded", timeout: 60_000 });
            await until(async () => b.loads() >= 1, 60_000);
            await sleep(2_000);
            const first = await look(b.page);
            console.log(`${tag}, first load:`, JSON.stringify(first));
            if (b.loads() > 1 || first.rendered || first.mount) {
                done("check-broken", `${tag}: the sabotage did not blank Discord (first load: ${JSON.stringify(first)}).`);
                return;
            }
            step(first.vencord === true, `${tag}: Vencord started on the first load`);
            // Step 1: one reload WITH Subline.
            if (!step(!!(await until(async () => b.loads() >= 2, RELOAD_MS)), `${tag}: step 1, the guard reloaded (after ${Math.round((Date.now() - t0) / 1000)} s)`)) {
                done("fail", `${tag}: Discord stayed blank and the guard did NOT reload it.`);
                return;
            }
            await sleep(2_000);
            const s1 = await look(b.page);
            step(s1.vencord === true && s1.rendered === false, `${tag}: step 1 ran WITH Subline, still blank (vencord ${s1.vencord}, rendered ${s1.rendered})`);
            step(s1.rec?.step?.n === 1 && !s1.rec?.bad, `${tag}: step 1 stored before its reload, nothing held (${JSON.stringify(s1.rec)})`);
            // Step 2: one reload WITHOUT Subline.
            if (!step(!!(await until(async () => b.loads() >= 3, RELOAD_MS)), `${tag}: step 2, the guard reloaded again (after ${Math.round((Date.now() - t0) / 1000)} s)`)) {
                done("fail", `${tag}: still blank after step 1 and the guard did NOT reload without Subline.`);
                return;
            }
            if (kind === "subline") {
                const r = await until(async () => { const v = await look(b.page); return v.rendered && v.rec?.bad ? v : null; }, RENDER_MS);
                if (!r) {
                    if (!(await control())) done("inconclusive", "After step 2 Discord did not render, and not without the add-on either.");
                    else { step(false, "step 2: Discord rendered without Subline"); done("fail", "After the reload without Subline Discord did NOT render (or nothing was held)."); }
                    return;
                }
                step(true, "step 2: Discord rendered without Subline");
                step(r.vencord === false, "step 2: Vencord not started");
                const n = await until(async () => (await look(b.page)).notice, 10_000);
                step(!!n, "held: the pause notice is on the page");
                const bad = r.rec?.bad;
                step(!!bad && bad.v === version && /^[0-9a-f]{16}$/.test(String(bad.id)) && r.rec.trips === 1 && !r.rec.step, `held: the stored trip names ${version} (${JSON.stringify(r.rec)})`);
                const rep = await until(async () => b.caught.find(c => c.url.endsWith("/v1/patch-health") && c.body.includes("guard:bootGuard")), REPORT_MS);
                if (step(!!rep, `held: report caught on its way to the relay (relay calls caught: ${b.caught.map(c => c.url.replace("https://relay.subline.page", "")).join(", ") || "none"})`)) {
                    let body = null;
                    try { body = JSON.parse(rep.body); } catch { /* checked below */ }
                    step(body?.plugin === version && body?.build === bad?.id && body?.failed?.[0]?.find === "guard:bootGuard" && body?.channel === channel, `held: report names ${version}, its build and ${channel} (${rep.body.slice(0, 300)})`);
                    const off = await until(async () => (await look(b.page)).rec?.report === false, 10_000);
                    step(!!off, "held: the report is marked sent");
                }
                await sleep(STAY_MS);
                const last = await look(b.page);
                step(b.loads() === 3, `held: no third reload (loads: ${b.loads()})`);
                step(last.rendered === true, "held: Discord still rendered at the end");
                return;
            }
            // kind "discord": blank without Subline too.
            const ns = await until(async () => { const v = await look(b.page); return v.rec?.notSubline ? v : null; }, RENDER_MS);
            if (!step(!!ns, `not Subline: the guard recorded it after step 2 (${JSON.stringify((await look(b.page)).rec)})`)) {
                done("fail", "Discord blank without Subline too, and the guard did not decide 'not Subline'.");
                return;
            }
            step(ns.vencord === false && ns.rendered === false, `not Subline: step 2 ran without Subline and stayed blank (vencord ${ns.vencord}, rendered ${ns.rendered})`);
            step(!ns.rec.bad && !ns.rec.step && ns.rec.report !== true && ns.rec.notSubline.v === version, `not Subline: nothing held, no step left, no report flagged (${JSON.stringify(ns.rec)})`);
            step(ns.notice === false, "not Subline: no pause notice");
            await sleep(STAY_MS);
            step(b.loads() === 3, `not Subline: no third reload (loads: ${b.loads()})`);
            const told = b.caught.filter(c => c.url.endsWith("/v1/patch-health") && c.body.includes("guard:bootGuard"));
            step(told.length === 0, `not Subline: no guard report to the relay (relay calls caught: ${b.caught.map(c => c.url.replace("https://relay.subline.page", "")).join(", ") || "none"})`);
            // Discord works again: the next load runs Subline.
            await b.page.removeScriptToEvaluateOnNewDocument(sabotage.identifier);
            await b.page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
            const back = await until(async () => { const v = await look(b.page); return v.rendered ? v : null; }, RENDER_MS);
            if (!back) {
                if (!(await control())) done("inconclusive", "After the not-Subline case Discord did not render, and not without the add-on either.");
                else { step(false, "next load: Discord rendered"); done("fail", "After the not-Subline case the next load did not render."); }
                return;
            }
            step(back.vencord === true, `next load: Subline runs again (vencord ${back.vencord})`);
            step(!back.rec?.bad, `next load: nothing held (${JSON.stringify(back.rec)})`);
        } finally { await b.browser.close().catch(() => { }); }
    }
    if (verdict === "pass") await blankRun("subline");
    if (verdict === "pass") await blankRun("discord");

    if (verdict === "pass" && steps.some(s => !s.ok)) done("fail", steps.filter(s => !s.ok).map(s => s.what).join("; "));
    const report = { channel, host: HOST, addonVersion: version, verdict, why, steps };
    if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
    console.log(`boot guard ${version} ${channel}: ${verdict.toUpperCase()} — ${why}`);
    return { pass: 0, fail: 1, inconclusive: 2 }[verdict] ?? 3;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().then(c => process.exit(c), e => { console.error(`bootGuardCheck: ${e?.stack ?? e}`); process.exit(3); });
}
