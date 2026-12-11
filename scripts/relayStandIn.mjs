#!/usr/bin/env node
/**
 * A local stand-in for relay.subline.page, for the desktop boot guard check
 * (.github/workflows/boot-guard-check.yml): the workflow points the relay's
 * name at 127.0.0.1, so a test never reaches the real relay (no owner mail).
 * Every request is answered {"ok":true} and written as one JSON line.
 *
 *   sudo node relayStandIn.mjs <key.pem> <cert.pem> <out.jsonl>
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:https";

const [key, cert, out] = process.argv.slice(2);
if (!key || !cert || !out) { console.error("usage: relayStandIn.mjs <key.pem> <cert.pem> <out.jsonl>"); process.exit(64); }
createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    let body = "";
    req.on("data", d => { body += d; if (body.length > 65_536) req.destroy(); });
    req.on("end", () => {
        appendFileSync(out, JSON.stringify({ at: Date.now(), method: req.method, url: req.url, install: req.headers["x-subline-install"] ?? null, body }) + "\n", { mode: 0o644 });
        res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}");
    });
}).listen(443, "127.0.0.1", () => console.log("relay stand-in on 127.0.0.1:443"));
