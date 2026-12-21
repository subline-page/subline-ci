/**
 * A LOCAL DISCORD UPDATE ENDPOINT for the "Discord is running when the update
 * comes" cases of scripts/discordFirstStart.mjs (running, tray, killed).
 *
 * WHY (Discord's own code, app_bootstrap in resources/app.asar, read on Stable
 * 1.0.9270 and 1.0.9275 and Canary 1.0.1441, 2026-12-21):
 *   bootstrapConstants: NEW_UPDATE_ENDPOINT = settings.get("NEW_UPDATE_ENDPOINT") || "https://updates.discord.com/"
 *   splash and core:    the native updater (updater.node) reads its manifest from that endpoint.
 * So with the setting pointed here, Discord's real updater asks THIS server
 * what the newest host is. While HELD it answers "the old host is the newest"
 * (the same manifest the pinned-manifest setting uses, built by pinOld from
 * Discord's CDN), so the old Discord starts and runs with Subline exactly as a
 * user's does. RELEASED, every request goes to updates.discord.com unchanged,
 * so the running Discord's next update check finds the real new host: what a
 * user's Discord sees when Discord publishes a host while it runs. The
 * packages themselves always come from Discord's CDN (the manifests name them).
 *
 * The pinned-manifest setting cannot do this: it is read once at start and
 * set into the native updater (setPinnedManifestSync), so a running Discord
 * that started pinned never sees the new host.
 *
 * This server decides nothing about the verdict. It only serves, and records
 * every request it answered (the timeline shows what Discord asked, and when).
 */
import { createServer } from "node:http";

/** Where the request goes: "hold" (serve the held manifest) or "proxy" (Discord's real endpoint). */
export function routeRequest(pathAndQuery, mode) {
    let url;
    try {
        url = new URL(pathAndQuery, "http://endpoint.local");
    } catch {
        return "proxy";
    }
    // Routing only: the manifest that names the newest host is the one held back.
    const isLatestManifest = url.pathname.replace(/\/+$/, "").endsWith("/manifests/latest");
    return mode === "hold" && isLatestManifest ? "hold" : "proxy";
}

/**
 * Start the endpoint on 127.0.0.1 (a free port). `hold` is the manifest served
 * for the newest-host request while held. Returns its base URL (with the
 * trailing slash Discord's default has), release(), requests and close().
 */
export async function startEndpoint({ hold, upstream = "https://updates.discord.com", log = () => { }, fetchImpl = fetch }) {
    let mode = "hold";
    const requests = [];
    const body = Buffer.from(JSON.stringify(hold));
    const server = createServer(async (req, res) => {
        const route = routeRequest(req.url ?? "/", mode);
        const rec = { at: new Date().toISOString(), method: req.method, path: (req.url ?? "").slice(0, 300), route, status: null };
        requests.push(rec);
        try {
            if (route === "hold") {
                res.writeHead(200, { "content-type": "application/json", "content-length": body.length });
                res.end(body);
                rec.status = 200;
            } else {
                const chunks = [];
                for await (const c of req) chunks.push(c);
                const headers = {};
                for (const [k, v] of Object.entries(req.headers)) if (!["host", "connection", "content-length", "accept-encoding"].includes(k)) headers[k] = v;
                const up = await fetchImpl(upstream + (req.url ?? "/"), { method: req.method, headers, body: chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined, redirect: "follow" });
                const buf = Buffer.from(await up.arrayBuffer());
                const out = {};
                up.headers.forEach((v, k) => { if (!["content-encoding", "content-length", "transfer-encoding", "connection"].includes(k)) out[k] = v; });
                out["content-length"] = buf.length;
                res.writeHead(up.status, out);
                res.end(buf);
                rec.status = up.status;
            }
        } catch (e) {
            rec.status = 502;
            rec.error = String(e?.message ?? e).slice(0, 200);
            try { res.writeHead(502); res.end(); } catch { /* gone */ }
        }
        log(`ENDPOINT ${rec.method} ${rec.path} -> ${rec.route} ${rec.status}${rec.error ? " " + rec.error : ""}`);
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const { port } = server.address();
    return {
        url: `http://127.0.0.1:${port}/`,
        requests,
        mode: () => mode,
        release() { mode = "released"; log("ENDPOINT released: Discord's real update endpoint from now on"); },
        close: () => new Promise(r => server.close(() => r()))
    };
}
