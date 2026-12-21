/**
 * A tiny Chrome DevTools Protocol client for scripts/discordFirstStart.mjs:
 * the running old Discord is started with Chromium's --remote-debugging-port
 * (127.0.0.1 only) so the check can ask it, without any click, to do what
 * Discord's own web client asks it to do (Discord's real code, desktop_core
 * core.asar and mainScreenPreload.js, Canary 1.0.1441 / Stable 1.0.9275):
 *
 *   DiscordNative.ipc.send("CHECK_FOR_UPDATES")  the renderer's update check:
 *       core: ipcMain.on(UpdaterEvents.CHECK_FOR_UPDATES) -> checkForUpdatesWithUpdater
 *       -> installBackgroundUpdates -> updater.updateToLatestWithOptions; a host
 *       install emits "host-updated" and the window gets UPDATE_DOWNLOADED.
 *   DiscordNative.ipc.send("QUIT_AND_INSTALL")   the "restart to update" button:
 *       core: ipcMain.on(UpdaterEvents.QUIT_AND_INSTALL) -> updater.quitAndInstallUpdates()
 *       -> _relaunchToNewHost: Windows app.relaunch through the root launcher
 *       (updater_launcher.exe, "--processStartAndWait") when launcher_settings.toml
 *       allows it, else app.once("will-quit", spawn(app-<new>\Discord.exe));
 *       then app.quit(). macOS: the native updater's UpdateMacOSHostVersion.
 * Both events are on the preload's RENDERER_IPC_SEND_WHITELIST: Discord's web
 * client sends them itself.
 *
 *   Browser.close (the browser target): Electron quits the app (app.quit():
 *       before-quit, will-quit), as the tray's "Quit Discord" does.
 *
 * Node 22's global WebSocket; no dependency.
 */

/** The DevTools targets of the Discord listening on `port` (empty when none answers). */
export async function cdpTargets(port) {
    try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        return res.ok ? await res.json() : [];
    } catch {
        return [];
    }
}

/**
 * Discord's main window: a page on discord.com or discordapp.com (the splash
 * is a local file). Stable 1.0.9274 on a fresh install opens
 * https://discordapp.com/login (run 50722462555), Canary canary.discord.com.
 */
export function pickMainWindow(targets) {
    return (targets ?? []).find(t => {
        if (t?.type !== "page" || typeof t.webSocketDebuggerUrl !== "string") return false;
        try {
            const host = new URL(t.url).hostname;
            return ["discord.com", "discordapp.com"].some(d => host === d || host.endsWith(`.${d}`));
        } catch {
            return false;
        }
    }) ?? null;
}

/** One CDP command on a target's WebSocket; resolves with its result (or throws its error). */
export function cdpSend(wsUrl, method, params = {}, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
        let done = false;
        const ws = new WebSocket(wsUrl);
        const finish = (fn, v) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { ws.close(); } catch { /* gone */ }
            fn(v);
        };
        const timer = setTimeout(() => finish(reject, new Error(`CDP ${method}: no answer in ${timeoutMs} ms`)), timeoutMs);
        ws.addEventListener("open", () => ws.send(JSON.stringify({ id: 1, method, params })));
        ws.addEventListener("message", ev => {
            let msg;
            try { msg = JSON.parse(String(ev.data)); } catch { return; }
            if (msg.id !== 1) return;
            if (msg.error) finish(reject, new Error(`CDP ${method}: ${msg.error.message}`));
            else finish(resolve, msg.result);
        });
        // Browser.close: the app quits and the socket drops; that is the answer.
        ws.addEventListener("close", () => finish(method === "Browser.close" ? resolve : reject, method === "Browser.close" ? { closed: true } : new Error(`CDP ${method}: socket closed`)));
        ws.addEventListener("error", () => finish(reject, new Error(`CDP ${method}: socket error`)));
    });
}

/** Evaluate an expression in a page; returns its value (by value) or throws the page's exception. */
export async function cdpEvaluate(wsUrl, expression) {
    const r = await cdpSend(wsUrl, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r?.exceptionDetails) throw new Error(`page threw: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`.slice(0, 300));
    return r?.result?.value;
}

/** Browser.close on the browser target (Electron: app.quit()). */
export async function cdpBrowserClose(port) {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    return cdpSend(v.webSocketDebuggerUrl, "Browser.close", {}, 15_000);
}
