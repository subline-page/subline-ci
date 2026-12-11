#!/usr/bin/env node
/**
 * Boot check: does Discord's web app still START with a given Subline add-on?
 *
 * checkPatches.mjs only asks "does each find still match the bundle text". A
 * patch can match and still kill Discord at run time (2026-11-07: add-on 0.2.9
 * left discord.com blank while every find matched). This script runs the real
 * thing: Chrome for Testing, the unpacked add-on, Discord's public login page.
 *
 * Verdicts (exit code):
 *   pass          0  Discord rendered its UI AND Vencord + Subline were running.
 *   fail          1  With the add-on Discord did not render (or threw), while a
 *                    control run without the add-on rendered fine.
 *   inconclusive  2  The control run failed too (Discord down, Cloudflare,
 *                    network) or the add-on never loaded. Never counted as pass.
 *
 * Usage: node scripts/bootCheck.mjs --addon <unpacked dir> --channel stable|ptb|canary [--json out.json] [--label store|feed|candidate]
 * The report carries the label and the add-on's version (its manifest), for scripts/compat.mjs boot-decide.
 * Needs: puppeteer (with Chrome for Testing; branded Chrome refuses unpacked add-ons).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const arg = name => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : undefined; };
const addon = arg("addon") && resolve(arg("addon"));
const channel = arg("channel") ?? "stable";
const jsonOut = arg("json");
const label = arg("label") ?? "store";
const HOST = { stable: "discord.com", ptb: "ptb.discord.com", canary: "canary.discord.com" }[channel];
if (!addon || !HOST) { console.error("usage: bootCheck.mjs --addon <dir> --channel stable|ptb|canary [--json out]"); process.exit(64); }

const RENDER_MS = 45_000;   // Discord's UI must appear within this, counted from navigation
const SETTLE_MS = 8_000;    // after it appears, keep listening for late crashes
const { default: puppeteer } = await import("puppeteer");

/** One run. withAddon=false is the control: same browser, same page, no add-on. */
async function run(withAddon) {
    const browser = await puppeteer.launch({
        headless: true,
        pipe: true,
        enableExtensions: withAddon ? [addon] : false,
        args: ["--no-sandbox", "--disable-dev-shm-usage", "--lang=en-US"],
    });
    const errors = [], logs = [];
    try {
        const page = await browser.newPage();
        page.on("pageerror", e => errors.push("pageerror: " + (e?.message ?? String(e)).slice(0, 500)));
        page.on("console", m => {
            const t = m.text();
            if (m.type() === "error") errors.push("console: " + t.slice(0, 500));
            if (/Vencord|Patcher|Subline|VcTranslate/i.test(t)) logs.push(m.type() + ": " + t.slice(0, 300));
        });
        await page.goto(`https://${HOST}/login`, { waitUntil: "domcontentloaded", timeout: 60_000 });

        // Discord's UI = #app-mount holds real elements (login form, or the app when a session exists).
        const rendered = await page.waitForFunction(() => {
            const m = document.getElementById("app-mount");
            return !!m && m.querySelectorAll("input, button, nav, [role=button]").length > 0;
        }, { timeout: RENDER_MS, polling: 500 }).then(() => true, () => false);
        if (rendered) await new Promise(r => setTimeout(r, SETTLE_MS));

        const state = await page.evaluate(() => {
            const m = document.getElementById("app-mount");
            const V = globalThis.Vencord;
            const plugin = V?.Plugins?.plugins?.VcTranslate;
            return {
                stillRendered: !!m && m.querySelectorAll("input, button, nav, [role=button]").length > 0,
                mountChildren: m ? m.childElementCount : -1,
                vencord: !!V,
                subline: !!plugin && (V.Plugins.isPluginEnabled?.("VcTranslate") ?? !!plugin.started),
                title: document.title,
                buildNumber: globalThis.GLOBAL_ENV?.BUILD_NUMBER ?? null,
            };
        }).catch(e => ({ evalError: String(e?.message ?? e) }));
        return { rendered: rendered && state.stillRendered === true, ...state, errors, logs };
    } finally {
        await browser.close().catch(() => {});
    }
}

const control = await run(false);
const withAddon = await run(true);

let verdict, why;
if (!control.rendered) { verdict = "inconclusive"; why = "Discord did not render even without the add-on (outage, Cloudflare or network)."; }
else if (!withAddon.vencord) { verdict = withAddon.rendered ? "inconclusive" : "fail"; why = withAddon.rendered ? "The add-on did not load Vencord, so nothing was tested." : "Discord did not render with the add-on, and Vencord never started."; }
else if (!withAddon.rendered) { verdict = "fail"; why = "Discord rendered without the add-on but NOT with it."; }
else if (!withAddon.subline) { verdict = "fail"; why = "Discord rendered, but the Subline plugin is not running."; }
else { verdict = "pass"; why = "Discord rendered with Vencord and Subline running."; }

let addonVersion = null;
try { addonVersion = JSON.parse(readFileSync(join(addon, "manifest.json"), "utf8")).version ?? null; } catch { /* reported as null */ }
const report = { label, addonVersion, channel, host: HOST, addon, verdict, why, control, withAddon };
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
console.log(`${label} ${addonVersion ?? "?"} ${channel}: ${verdict.toUpperCase()} — ${why}`);
console.log(`  build ${withAddon.buildNumber ?? control.buildNumber ?? "?"}; mount children ${withAddon.mountChildren}; ${withAddon.errors?.length ?? 0} errors with add-on, ${control.errors.length} without`);
for (const e of (withAddon.errors ?? []).slice(0, 15)) console.log("  ! " + e);
process.exit(verdict === "pass" ? 0 : verdict === "fail" ? 1 : 2);
