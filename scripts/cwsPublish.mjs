#!/usr/bin/env node
/**
 * Upload the add-on zip to the Chrome Web Store and submit it for publishing
 * (Chrome Web Store API v2). Run only by patch-fix-publish.yml, AFTER the
 * feed release went out, so a store problem never holds back the feed.
 *
 *   node scripts/cwsPublish.mjs --zip FILE --version X.Y.Z --item ID --out result.json
 *
 * Secrets from the environment, never from arguments:
 *   CWS_CLIENT_ID, CWS_CLIENT_SECRET, CWS_REFRESH_TOKEN   an OAuth client and its
 *       refresh token with the scope https://www.googleapis.com/auth/chromewebstore
 *   CWS_PUBLISHER_ID   the publisher id (Chrome Web Store dashboard, Account)
 *
 * Result (always written, exit 0 unless usage is wrong):
 *   state "waiting"    a secret is missing; nothing was sent
 *   state "submitted"  uploaded, version checked, submitted (Google reviews it)
 *   state "failed"     with why: the step that failed and Google's answer, clipped
 * Never prints a token or a secret.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CWS_SECRETS = ["CWS_CLIENT_ID", "CWS_CLIENT_SECRET", "CWS_REFRESH_TOKEN", "CWS_PUBLISHER_ID"];
const API = "https://chromewebstore.googleapis.com";
const clip = s => String(s ?? "").replace(/[^\x20-\x7e]/g, " ").slice(0, 300);

async function answer(res) {
    const text = await res.text().catch(() => "");
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { ok: res.ok, status: res.status, json, text };
}

/** The whole store step. fetchFn and sleep are injectable for the tests. */
export async function cwsPublish({ zip, version, item, env, fetchFn = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), polls = 12 }) {
    const missing = CWS_SECRETS.filter(k => !env[k]);
    if (missing.length) return { state: "waiting", why: `the repo secrets ${missing.join(", ")} are not set` };
    const fail = (step, a) => ({ state: "failed", why: `${step}: HTTP ${a.status} ${clip(a.json?.error?.message ?? a.json?.error_description ?? a.text)}` });
    try {
        const tok = await answer(await fetchFn("https://oauth2.googleapis.com/token", {
            method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: env.CWS_CLIENT_ID, client_secret: env.CWS_CLIENT_SECRET, refresh_token: env.CWS_REFRESH_TOKEN, grant_type: "refresh_token" }).toString()
        }));
        if (!tok.ok || !tok.json?.access_token) return fail("token", tok);
        const auth = { authorization: `Bearer ${tok.json.access_token}` };
        const name = `publishers/${encodeURIComponent(env.CWS_PUBLISHER_ID)}/items/${encodeURIComponent(item)}`;

        const up = await answer(await fetchFn(`${API}/upload/v2/${name}:upload`, { method: "POST", headers: { ...auth, "content-type": "application/zip" }, body: readFileSync(zip) }));
        if (!up.ok) return fail("upload", up);
        let uploadState = up.json?.uploadState ?? "UPLOAD_STATE_UNSPECIFIED";
        let crxVersion = up.json?.crxVersion ?? null;
        for (let i = 0; uploadState === "IN_PROGRESS" && i < polls; i++) {
            await sleep(10_000);
            const st = await answer(await fetchFn(`${API}/v2/${name}:fetchStatus`, { headers: auth }));
            if (!st.ok) return fail("upload status", st);
            uploadState = st.json?.lastAsyncUploadState ?? uploadState;
        }
        if (uploadState !== "SUCCEEDED") return { state: "failed", why: `upload: the store says ${uploadState}` };
        // Release gate on the store side: the store took exactly this version.
        if (crxVersion !== null && crxVersion !== version) return { state: "failed", why: `upload: the store read version ${crxVersion}, not ${version}` };

        const pub = await answer(await fetchFn(`${API}/v2/${name}:publish`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ publishType: "DEFAULT_PUBLISH" }) }));
        if (!pub.ok) return fail("publish", pub);
        return { state: "submitted", why: null, itemState: pub.json?.state ?? null, crxVersion: crxVersion ?? version };
    } catch (e) {
        return { state: "failed", why: `network: ${clip(e?.message ?? e)}` };
    }
}

/** The mail line for a result. */
export function cwsLine(r, version) {
    if (r.state === "submitted") return `Chrome Web Store: add-on ${version} uploaded and submitted (${r.itemState ?? "in review"}). Google reviews it; users get it after that.`;
    if (r.state === "waiting") return `Chrome Web Store: waiting for the secrets. Upload subline-chromium-${version}.zip by hand, or set ${CWS_SECRETS.join(", ")} (${r.why}).`;
    return `Chrome Web Store: the upload FAILED (${r.why}). Upload subline-chromium-${version}.zip from the release by hand.`;
}

async function main(argv) {
    const arg = n => { const i = argv.indexOf(n); return i === -1 ? null : argv[i + 1]; };
    if (!arg("--zip") || !arg("--version") || !arg("--item") || !arg("--out")) { console.error("usage: cwsPublish.mjs --zip F --version V --item ID --out F"); return 64; }
    const r = await cwsPublish({ zip: arg("--zip"), version: arg("--version"), item: arg("--item"), env: process.env });
    r.line = cwsLine(r, arg("--version"));
    writeFileSync(arg("--out"), JSON.stringify(r, null, 2));
    console.log(r.line);
    return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(`cwsPublish: ${e?.message ?? e}`); process.exit(2); });
}
