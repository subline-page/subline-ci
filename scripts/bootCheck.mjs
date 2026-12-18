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
 *   pass          0  Discord rendered its UI AND Vencord + Subline were running
 *                    (with --translate: AND a test message was translated end to end).
 *   fail          1  With the add-on Discord did not render (or threw), while a
 *                    control run without the add-on rendered fine. With
 *                    --translate also: Discord and Subline started, but the test
 *                    message's translation never reached its line.
 *   inconclusive  2  The control run failed too (Discord down, Cloudflare,
 *                    network) or the add-on never loaded, or (--translate) the
 *                    harness itself could not run its test. Never counted as pass.
 *
 * Usage: node scripts/bootCheck.mjs --addon <unpacked dir> --channel stable|ptb|canary [--json out.json] [--label store|feed|candidate] [--translate]
 * The report carries the label and the add-on's version (its manifest), for scripts/compat.mjs boot-decide.
 * Needs: puppeteer (with Chrome for Testing; branded Chrome refuses unpacked add-ons).
 * Self-contained: the workflows copy only this file beside puppeteer.
 *
 * --translate: after the boot verdict, translate one test message END TO END
 * through the plugin's own pipeline inside that real Discord page. Only the
 * network boundary is a stand-in: an offline transport on
 * `globalThis.__sublineWebTransport` (the contract in transport.ts), installed
 * before the add-on's own pageBridge.js (which then leaves it in place), and
 * the relay's host name does not resolve in that browser at all. No Discord
 * login (CI has no account): the plugin is given a made-up signed-in user, a
 * server channel on screen, and a message from someone else, by overriding
 * Discord's UserStore / SelectedChannelStore / ChannelStore methods in the page
 * and restarting the plugin (Vencord stopPlugin/startPlugin), so its start()
 * follows that account and asks the (stub) relay what it owns. The stub
 * answers an active AI plan, and a canned translation for every message it is
 * sent. The test message goes to the plugin's own MESSAGE_CREATE handlers (the
 * ones its start() subscribed), and the message's accessories (Vencord's
 * MessageAccessories, which the plugin registered) are rendered with Discord's
 * React. Pass needs the canned text on screen in that render. The report gets
 * a `translate` object { ok, status, why, ...diagnostics }.
 * --translate-negative (test only): the stub answers "no translation needed"
 * instead, which must read FAIL (proves the check can fail).
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The relay's host. With --translate it does not resolve in the browser at all. */
export const RELAY_HOST = "relay.subline.page";

/**
 * The offline stand-in for the add-on's web transport (transport.ts contract).
 * Runs IN THE PAGE (serialised with toString), so it must use nothing from
 * this module. Every method resolves, never rejects, with the shape native.ts
 * gives. Options: { canned, sourceLang, negative }.
 * Returns { transport, log }: log is every call, in order ({ method, at, ... }).
 */
export function makeStubTransport(o) {
    const log = [];
    const now = () => Date.now();
    const DAY = 86_400_000;
    const note = (method, detail) => {
        log.push({ method, at: now(), ...detail });
        if (log.length > 1000) log.shift();
    };
    const unavailable = () => ({ ok: false, error: "unavailable" });
    // An active AI plan, as the relay states it (native.ts RelayStatusResponse,
    // index.tsx applyStatus): no `linked` (an answer that says nothing about a
    // link: nothing to link, no sync), no code, no token.
    const status = () => ({
        ok: true, plan: "ai", used: 0, cap: 1000, serverNow: now(),
        automatic: true, ai: true, aiUntil: now() + 30 * DAY, tokenExpiresAt: now() + 7 * DAY,
        previews: { used: 0, cap: 5 }
    });
    const transport = {
        async translateBatch(engine, _apiKey, reqJson) {
            let req = null;
            try { req = JSON.parse(reqJson); } catch { /* answered below */ }
            const msgs = Array.isArray(req?.messages) ? req.messages.filter(m => m && typeof m.id === "string") : [];
            note("translateBatch", { engine, ids: msgs.map(m => m.id), targetLang: req?.targetLang ?? null, mode: req?.mode ?? null });
            if (req === null) return { ok: false, error: "HTTP 400 the request was not JSON" };
            const results = msgs.map(m => o.negative === true
                ? { id: m.id, skip: true }
                : { id: m.id, lang: o.sourceLang, text: o.canned, skip: false });
            return { ok: true, results, quotaLimitPerMinute: 60, serverNow: now() };
        },
        async relayStatus() { note("relayStatus", {}); return status(); },
        async relayLink() { note("relayLink", {}); return unavailable(); },
        async relayLinkPoll() { note("relayLinkPoll", {}); return unavailable(); },
        async relayMoveStart() { note("relayMoveStart", {}); return unavailable(); },
        async relayMoveFinish() { note("relayMoveFinish", {}); return unavailable(); },
        async relayCheckout() { note("relayCheckout", {}); return unavailable(); },
        async relayRedeem() { note("relayRedeem", {}); return unavailable(); },
        async relayPatchHealth() { note("relayPatchHealth", {}); return true; },
        async relaySendFeedback() { note("relaySendFeedback", {}); return unavailable(); },
        async relayChannels() { note("relayChannels", {}); return unavailable(); },
        async relayPrefs() { note("relayPrefs", {}); return unavailable(); },
        async relayEvent() { note("relayEvent", {}); return true; },
        async relaySwitch() { note("relaySwitch", {}); return null; },
        async relaySummary() { note("relaySummary", {}); return unavailable(); }
    };
    // Not enumerable, like pageBridge.js's: the bridge methods stay the list above.
    Object.defineProperty(transport, "onAddonGone", { enumerable: false, value: () => () => { } });
    Object.defineProperty(transport, "__sublineBootStub", { enumerable: false, value: true });
    return { transport, log };
}

/** The script that puts the stub on the page before anything else runs there. */
export function stubInstallSource(opts) {
    const install = (make, o) => {
        try {
            const { transport, log } = make(o);
            Object.defineProperty(window, "__sublineBootStubLog", { value: log, writable: false, configurable: false, enumerable: false });
            Object.defineProperty(window, "__sublineWebTransport", { value: Object.freeze(transport), writable: false, configurable: false, enumerable: false });
        } catch (err) {
            console.error("[boot-check] could not install the stub transport", err);
        }
    };
    return `(${install.toString()})(${makeStubTransport.toString()}, ${JSON.stringify(opts)});`;
}

/** The boot verdict, exactly as before --translate existed. */
export function bootVerdict(control, withAddon) {
    let verdict, why;
    if (!control.rendered) { verdict = "inconclusive"; why = "Discord did not render even without the add-on (outage, Cloudflare or network)."; }
    else if (!withAddon.vencord) { verdict = withAddon.rendered ? "inconclusive" : "fail"; why = withAddon.rendered ? "The add-on did not load Vencord, so nothing was tested." : "Discord did not render with the add-on, and Vencord never started."; }
    else if (!withAddon.rendered) { verdict = "fail"; why = "Discord rendered without the add-on but NOT with it."; }
    else if (!withAddon.subline) { verdict = "fail"; why = "Discord rendered, but the Subline plugin is not running."; }
    else { verdict = "pass"; why = "Discord rendered with Vencord and Subline running."; }
    return { verdict, why };
}

/**
 * The verdict with --translate: the boot verdict stands unless it is a pass;
 * a pass stays one only when the translation appeared. `t.status`: "ok" (the
 * canned translation was on screen), "broken" (Subline ran, the translation
 * did not appear: the add-on's fault), "harness" (the test could not run, for
 * a reason that is not the add-on's). Anything else is a broken harness too.
 */
export function translateVerdict(boot, t) {
    if (boot.verdict !== "pass") return boot;
    if (t?.status === "ok") return { verdict: "pass", why: "Discord rendered with Vencord and Subline running, and a test message was translated end to end." };
    if (t?.status === "broken") return { verdict: "fail", why: `Discord rendered with Vencord and Subline running, but translation is broken: ${t.why}` };
    return { verdict: "inconclusive", why: `Discord rendered with Vencord and Subline running, but the translation check could not run: ${t?.why ?? "no result"}` };
}

/**
 * The translation test, IN THE PAGE (serialised: uses nothing from this
 * module). Resolves { status: "ok" | "broken" | "harness", why, ...diagnostics }.
 * Every Discord store method it overrides is put back before it returns.
 */
async function driveTranslation(o) {
    const t0 = Date.now();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const d = { steps: [], handlerErrors: [] };
    const step = s => d.steps.push(`${Date.now() - t0}ms ${s}`);
    const restore = [];
    const own = (obj, name) => Object.prototype.hasOwnProperty.call(obj, name);
    const override = (obj, name, fn) => {
        const had = own(obj, name), prev = obj[name];
        obj[name] = fn;
        restore.push(() => { if (had) obj[name] = prev; else delete obj[name]; });
    };
    const log = window.__sublineBootStubLog;
    const calls = method => (log ?? []).filter(c => c.method === method);
    const result = (status, why) => {
        d.stubCalls = {};
        for (const c of log ?? []) d.stubCalls[c.method] = (d.stubCalls[c.method] ?? 0) + 1;
        d.translateRequests = calls("translateBatch").slice(0, 10).map(c => ({ ids: c.ids, targetLang: c.targetLang, mode: c.mode }));
        return { status, why, ...d, ms: Date.now() - t0 };
    };
    let root = null, box = null;
    try {
        const T = window.__sublineWebTransport;
        if (!Array.isArray(log) || T?.__sublineBootStub !== true) {
            return result("harness", "The offline stub is not the transport in the page (the add-on's own transport was there first), so nothing was translated: it would have gone to the real relay.");
        }
        const V = window.Vencord;
        const P = V?.Plugins, plugin = P?.plugins?.VcTranslate, C = V?.Webpack?.Common;
        const ps = V?.Settings?.plugins?.VcTranslate;
        const api = {
            "Vencord.Plugins.stopPlugin": typeof P?.stopPlugin === "function",
            "Vencord.Plugins.startPlugin": typeof P?.startPlugin === "function",
            "Vencord.Plugins.plugins.VcTranslate.start": typeof plugin?.start === "function",
            "Vencord.Webpack.Common": C !== null && typeof C === "object",
            "Vencord.Settings.plugins.VcTranslate": ps !== null && typeof ps === "object",
            "Vencord.Api.MessageAccessories._modifyAccessories": typeof V?.Api?.MessageAccessories?._modifyAccessories === "function"
        };
        const noApi = Object.keys(api).filter(k => !api[k]);
        if (noApi.length > 0) return result("harness", `Vencord does not offer what the test drives: ${noApi.join(", ")}.`);
        // Discord's own objects, as Vencord found them. The plugin needs every
        // one of these itself: one Vencord could not find is a broken add-on.
        const stores = {};
        for (const name of ["UserStore", "SelectedChannelStore", "ChannelStore", "FluxDispatcher", "React"]) {
            try { stores[name] = C[name]; } catch { stores[name] = undefined; }
        }
        const lost = Object.keys(stores).filter(k => stores[k] == null);
        if (lost.length > 0) return result("broken", `Vencord could not find Discord's ${lost.join(", ")}, which the plugin needs.`);
        const { UserStore, SelectedChannelStore, ChannelStore, FluxDispatcher, React } = stores;

        // A made-up signed-in user, a server channel on screen, a message from someone else.
        const ids = o.ids;
        const fakeUser = {
            id: ids.user, username: "subline_boot_check", globalName: null, discriminator: "0", avatar: null, bot: false, system: false,
            flags: 0, publicFlags: 0, premiumType: 0, email: null, verified: true, mfaEnabled: false,
            getAvatarURL: () => undefined, isStaff: () => false, hasFlag: () => false, isNonUserBot: () => false, isClaimed: () => true,
            toString() { return this.username; }
        };
        const author = { id: ids.author, username: "boot_check_friend", globalName: null, discriminator: "0", avatar: null, bot: false };
        const fakeChannel = {
            id: ids.channel, guild_id: ids.guild, type: 0, name: "general", nsfw: false, topic: null, parent_id: null,
            isPrivate: () => false, isDM: () => false, isGroupDM: () => false, isMultiUserDM: () => false, isThread: () => false,
            isGuildVoice: () => false, isGuildStageVoice: () => false, isNSFW: () => false, isForumChannel: () => false, isVocal: () => false,
            getGuildId: () => ids.guild
        };
        const origGetChannel = ChannelStore.getChannel;
        const origGetUser = UserStore.getUser;
        override(UserStore, "getCurrentUser", () => fakeUser);
        override(UserStore, "getUser", function (id) { return id === ids.user ? fakeUser : id === ids.author ? author : origGetUser.apply(this, arguments); });
        override(SelectedChannelStore, "getChannelId", () => ids.channel);
        override(ChannelStore, "getChannel", function (id) { return id === ids.channel ? fakeChannel : origGetChannel.apply(this, arguments); });
        d.targetLang = ps.targetLang ?? null;
        // Every server channel translates by default (settings.ts globalAuto, default on): kept on for the test.
        d.globalAutoBefore = ps.globalAuto ?? null;
        if (ps.globalAuto !== true) ps.globalAuto = true;
        step("Discord account, channel and settings in place");

        // Restart the plugin, so its start() follows that account. Its
        // MESSAGE_CREATE handlers are taken from that start, as Flux would
        // call them. The subscribe wrapper stays until the end.
        const handlers = [];
        const origSubscribe = FluxDispatcher.subscribe;
        override(FluxDispatcher, "subscribe", function (event, fn) {
            if (event === "MESSAGE_CREATE" && typeof fn === "function") handlers.push(fn);
            return origSubscribe.apply(this, arguments);
        });
        const origStart = plugin.start;
        let started = null;
        plugin.start = function () { const r = origStart.apply(this, arguments); started = Promise.resolve(r); return r; };
        let restarted;
        try {
            P.stopPlugin(plugin);
            restarted = P.startPlugin(plugin);
        } finally {
            plugin.start = origStart;
        }
        if (restarted === false || started === null) return result("broken", "Vencord could not start the plugin again (its start() threw).");
        const startOutcome = await Promise.race([
            started.then(() => "done", err => `threw: ${String(err?.message ?? err).slice(0, 200)}`),
            sleep(o.startMs).then(() => "timeout")
        ]);
        step(`plugin start(): ${startOutcome}`);
        if (startOutcome === "timeout") return result("broken", `The plugin's start() did not finish within ${o.startMs / 1000} s with a Discord account known.`);
        if (startOutcome !== "done") return result("broken", `The plugin's start() failed: ${startOutcome}.`);
        d.handlers = handlers.length;
        if (handlers.length === 0) return result("broken", "The plugin's start() subscribed no MESSAGE_CREATE handler.");

        // It asks the relay what this account owns (the stub: an active AI plan).
        const statusBy = Date.now() + o.statusMs;
        while (calls("relayStatus").length === 0 && Date.now() < statusBy) await sleep(250);
        if (calls("relayStatus").length === 0) return result("broken", `With a Discord account known, the plugin never asked the relay what it owns (${o.statusMs / 1000} s).`);
        step("the plugin asked the stub relay for the plan");
        await sleep(o.settleMs);

        box = document.createElement("div");
        box.setAttribute("data-subline-boot-check", "");
        box.style.cssText = "position:fixed;left:-10000px;top:0;width:600px;";
        document.body.appendChild(box);
        try { root = C.createRoot(box); } catch (err) { return result("harness", `Could not create a React root with Discord's createRoot: ${String(err?.message ?? err).slice(0, 200)}`); }

        // The test message: Spanish (German when the reader reads Spanish).
        const text = String(d.targetLang ?? "en").toLowerCase().startsWith("es")
            ? "Hallo zusammen, wie geht es euch heute? Wir sehen uns morgen beim Treffen."
            : "Hola a todos, ¿cómo están hoy? Nos vemos mañana en la reunión del equipo.";
        let sentId = null;
        for (let attempt = 0; attempt < o.attempts && sentId === null; attempt++) {
            const message = {
                id: (BigInt(ids.messageBase) + BigInt(attempt)).toString(), channel_id: ids.channel, guild_id: ids.guild, content: text, author,
                type: 0, timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, mention_everyone: false, mentions: [], mention_roles: [],
                attachments: [], embeds: [], pinned: false, flags: 0, components: []
            };
            // Draw the message's accessories first: the line must appear by itself when the answer lands.
            try {
                const elements = V.Api.MessageAccessories._modifyAccessories([], { message, channel: fakeChannel });
                root.render(React.createElement("div", { "data-message-id": message.id }, ...elements));
            } catch (err) {
                return result("harness", `Could not draw the message's accessories: ${String(err?.message ?? err).slice(0, 200)}`);
            }
            for (const fn of handlers) {
                try {
                    fn({ type: "MESSAGE_CREATE", channelId: ids.channel, guildId: ids.guild, message, optimistic: false, isPushNotification: false });
                } catch (err) {
                    d.handlerErrors.push(String(err?.message ?? err).slice(0, 200));
                }
            }
            step(`test message ${attempt + 1} handed to the plugin`);
            const by = Date.now() + o.requestMs;
            const sent = () => calls("translateBatch").some(c => c.ids.includes(message.id));
            while (Date.now() < by && !sent()) await sleep(200);
            if (sent()) sentId = message.id;
        }
        if (sentId === null) return result("broken", `The plugin never sent the test message to the relay (${o.attempts} tries, ${o.requestMs / 1000} s each).`);
        step("the plugin sent the test message to the stub relay");

        const shown = () => (box.textContent ?? "").includes(o.canned);
        const shownBy = Date.now() + o.renderMs;
        while (Date.now() < shownBy && !shown()) await sleep(200);
        d.shown = (box.textContent ?? "").slice(0, 300);
        if (!shown()) return result("broken", `The relay answered the test message, but its translation never appeared under it (shown: ${JSON.stringify(d.shown)}).`);
        step("the translation is on screen");
        return result("ok", "The test message was translated end to end: the plugin sent it to the (stub) relay and drew the answer under the message.");
    } catch (err) {
        return result("harness", `The test itself threw: ${String(err?.message ?? err).slice(0, 300)}`);
    } finally {
        try { root?.unmount(); } catch { /* the page goes anyway */ }
        try { box?.remove(); } catch { /* the page goes anyway */ }
        for (const undo of restore.reverse()) { try { undo(); } catch { /* best effort */ } }
    }
}

/** The in-page options for one translation test. */
export function translateOptions(negative, nonce) {
    return {
        canned: `Subline boot check translation ${nonce}`,
        sourceLang: "es",
        negative,
        ids: {
            user: "1180000000000000001", channel: "1180000000000000002", guild: "1180000000000000003",
            author: "1180000000000000004", messageBase: "1180000000000000101"
        },
        startMs: 30_000, statusMs: 15_000, settleMs: 1_500, attempts: 3, requestMs: 10_000, renderMs: 15_000
    };
}

async function main() {
    const arg = name => { const i = process.argv.indexOf("--" + name); return i > 0 ? process.argv[i + 1] : undefined; };
    const flag = name => process.argv.includes("--" + name);
    const addon = arg("addon") && resolve(arg("addon"));
    const channel = arg("channel") ?? "stable";
    const jsonOut = arg("json");
    const label = arg("label") ?? "store";
    const negative = flag("translate-negative");
    const translate = flag("translate") || negative;
    const HOST = { stable: "discord.com", ptb: "ptb.discord.com", canary: "canary.discord.com" }[channel];
    if (!addon || !HOST) { console.error("usage: bootCheck.mjs --addon <dir> --channel stable|ptb|canary [--json out]"); process.exit(64); }

    const RENDER_MS = 45_000;   // Discord's UI must appear within this, counted from navigation
    const SETTLE_MS = 8_000;    // after it appears, keep listening for late crashes
    const { default: puppeteer } = await import("puppeteer");
    const tOpts = translate ? translateOptions(negative, Math.random().toString(36).slice(2, 10)) : null;

    /** One run. withAddon=false is the control: same browser, same page, no add-on. */
    async function run(withAddon) {
        const testing = translate && withAddon;
        const args = ["--no-sandbox", "--disable-dev-shm-usage", "--lang=en-US"];
        // The translation test never reaches the real relay, from the page or the add-on's background.
        if (testing) args.push(`--host-resolver-rules=MAP ${RELAY_HOST} ~NOTFOUND`);
        const browser = await puppeteer.launch({
            headless: true,
            pipe: true,
            enableExtensions: withAddon ? [addon] : false,
            args,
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
            if (testing) await page.evaluateOnNewDocument(stubInstallSource(tOpts));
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
            const out = { rendered: rendered && state.stillRendered === true, ...state, errors, logs };
            if (!testing) return out;

            // The translation test, on the same page, once the boot state is taken.
            const bootErrors = errors.length, bootLogs = logs.length;
            let t;
            const started = Date.now();
            if (!(out.rendered && out.vencord && out.subline)) {
                t = { status: "skipped", why: "Discord and Subline did not both start, so nothing was translated." };
            } else {
                t = await page.evaluate(driveTranslation, tOpts)
                    .catch(e => ({ status: "harness", why: `The test could not run in the page: ${String(e?.message ?? e).slice(0, 300)}` }));
                t.stillRendered = await page.evaluate(() => {
                    const m = document.getElementById("app-mount");
                    return !!m && m.querySelectorAll("input, button, nav, [role=button]").length > 0;
                }).catch(() => null);
            }
            t.totalMs = Date.now() - started;
            t.negative = negative;
            t.relayBlocked = RELAY_HOST;
            t.pageErrors = errors.slice(bootErrors, bootErrors + 15);
            t.logs = logs.slice(bootLogs, bootLogs + 40);
            return { ...out, errors: errors.slice(0, bootErrors), logs: logs.slice(0, bootLogs), translate: t };
        } finally {
            await browser.close().catch(() => {});
        }
    }

    const control = await run(false);
    const withAddon = await run(true);

    const boot = bootVerdict(control, withAddon);
    let tr = null;
    if (translate) {
        const { status = "skipped", why = "no result", ...rest } = withAddon.translate ?? {};
        delete withAddon.translate;
        // What the verdict was decided on comes first.
        tr = { ok: status === "ok", status, why, ...rest };
    }
    const { verdict, why } = translate ? translateVerdict(boot, tr) : boot;

    let addonVersion = null;
    try { addonVersion = JSON.parse(readFileSync(join(addon, "manifest.json"), "utf8")).version ?? null; } catch { /* reported as null */ }
    const report = { label, addonVersion, channel, host: HOST, addon, verdict, why, control, withAddon };
    if (translate) report.translate = tr;
    if (jsonOut) writeFileSync(jsonOut, JSON.stringify(report, null, 2));
    console.log(`${label} ${addonVersion ?? "?"} ${channel}: ${verdict.toUpperCase()} — ${why}`);
    console.log(`  build ${withAddon.buildNumber ?? control.buildNumber ?? "?"}; mount children ${withAddon.mountChildren}; ${withAddon.errors?.length ?? 0} errors with add-on, ${control.errors.length} without`);
    for (const e of (withAddon.errors ?? []).slice(0, 15)) console.log("  ! " + e);
    if (translate) {
        console.log(`  translate${negative ? " (negative test)" : ""}: ${tr.status} in ${tr.totalMs ?? 0} ms — ${tr.why}`);
        for (const s of tr.steps ?? []) console.log("    " + s);
        for (const e of tr.pageErrors ?? []) console.log("  ! " + e);
    }
    process.exit(verdict === "pass" ? 0 : verdict === "fail" ? 1 : 2);
}

// Run as a script always; only a test (vitest) imports it for its helpers.
// Never a silent exit 0: a path that does not compare still runs the check.
const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain || !process.env.VITEST) await main();
