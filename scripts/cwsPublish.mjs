#!/usr/bin/env node
/**
 * Upload the add-on zip to the Chrome Web Store and submit it for publishing
 * (Chrome Web Store API v2). Run by patch-fix-publish.yml and
 * release-publish.yml AFTER the feed release went out, so a store problem
 * never holds back the feed, and by store-upload.yml for a release that is
 * out already (a full release from the owner's Mac, or a retry). The four
 * secrets are set in subline-page/subline-ci (since 2026-12-11).
 *
 *   node scripts/cwsPublish.mjs --zip FILE --version X.Y.Z --item ID --out result.json [--ensure]
 *
 * --ensure (2026-12-19): first read what the store has (fetchStatus: the
 * published and the submitted revision's crxVersion). This version or a
 * newer one there already: state "already", nothing is sent. So a second run
 * after a cut-off one never uploads twice, and never skips a missing upload.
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
 *   state "already"    (--ensure) the store has this version or a newer one,
 *                      published or in review (store)
 * Never prints a token or a secret.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { cmpVersion } from "./compat.mjs";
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

/** The access token, or a failed result. */
async function token(env, fetchFn, fail) {
    const tok = await answer(await fetchFn("https://oauth2.googleapis.com/token", {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: env.CWS_CLIENT_ID, client_secret: env.CWS_CLIENT_SECRET, refresh_token: env.CWS_REFRESH_TOKEN, grant_type: "refresh_token" }).toString()
    }));
    if (!tok.ok || !tok.json?.access_token) return { failed: fail("token", tok) };
    return { auth: { authorization: `Bearer ${tok.json.access_token}` } };
}

/** The highest crxVersion of a revision status (published or submitted), or null. */
export function revisionVersion(status) {
    const vs = (status?.distributionChannels ?? []).map(c => c?.crxVersion).filter(v => typeof v === "string" && /^\d+(\.\d+)*$/.test(v));
    return vs.sort(cmpVersion).at(-1) ?? null;
}

/**
 * --ensure: what the store has now, then the upload only if it is behind.
 * "already" names where the version is: published, or submitted (in review).
 */
export async function cwsEnsure({ zip, version, item, env, fetchFn = fetch, sleep, polls }) {
    const missing = CWS_SECRETS.filter(k => !env[k]);
    if (missing.length) return { state: "waiting", why: `the repo secrets ${missing.join(", ")} are not set` };
    const fail = (step, a) => ({ state: "failed", why: `${step}: HTTP ${a.status} ${clip(a.json?.error?.message ?? a.json?.error_description ?? a.text)}` });
    try {
        const t = await token(env, fetchFn, fail);
        if (t.failed) return t.failed;
        const name = `publishers/${encodeURIComponent(env.CWS_PUBLISHER_ID)}/items/${encodeURIComponent(item)}`;
        const st = await answer(await fetchFn(`${API}/v2/${name}:fetchStatus`, { headers: t.auth }));
        if (!st.ok) return fail("store status", st);
        const published = revisionVersion(st.json?.publishedItemRevisionStatus);
        const submitted = revisionVersion(st.json?.submittedItemRevisionStatus);
        if (published && cmpVersion(published, version) >= 0) return { state: "already", why: null, where: "published", crxVersion: published };
        if (submitted && cmpVersion(submitted, version) >= 0) return { state: "already", why: null, where: "in review", crxVersion: submitted, itemState: st.json?.submittedItemRevisionStatus?.state ?? null };
        // An older version is still in Google's review: the store refuses any
        // upload until that review ends. Nothing is sent; store-upload.yml's
        // hourly run sends this version once the review is over.
        const reviewState = st.json?.submittedItemRevisionStatus?.state ?? null;
        if (submitted && reviewState === "PENDING_REVIEW") return { state: "queued", why: `${submitted} is in review`, crxVersion: submitted, itemState: reviewState };
    } catch (e) {
        return { state: "failed", why: `network: ${clip(e?.message ?? e)}` };
    }
    return cwsPublish({ zip, version, item, env, fetchFn, sleep, polls });
}

/** The whole store step. fetchFn and sleep are injectable for the tests. */
export async function cwsPublish({ zip, version, item, env, fetchFn = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), polls = 12 }) {
    const missing = CWS_SECRETS.filter(k => !env[k]);
    if (missing.length) return { state: "waiting", why: `the repo secrets ${missing.join(", ")} are not set` };
    const fail = (step, a) => ({ state: "failed", why: `${step}: HTTP ${a.status} ${clip(a.json?.error?.message ?? a.json?.error_description ?? a.text)}` });
    try {
        const t = await token(env, fetchFn, fail);
        if (t.failed) return t.failed;
        const auth = t.auth;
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
    if (r.state === "already") return `Chrome Web Store: ${r.crxVersion} is ${r.where} already (nothing sent).`;
    if (r.state === "submitted") return `Chrome Web Store: add-on ${version} uploaded and submitted (${r.itemState ?? "in review"}). Google reviews it; users get it after that.`;
    if (r.state === "waiting") return `Chrome Web Store: waiting for the secrets, nothing was sent (${r.why} in subline-page/subline-ci). Then dispatch store-upload.yml with version ${version}.`;
    if (r.state === "queued") return `Chrome Web Store: ${r.crxVersion} is still in Google's review, so ${version} waits. store-upload.yml sends it by itself within an hour after that review ends.`;
    return `Chrome Web Store: the upload FAILED (${r.why}). store-upload.yml tries again by itself every hour.`;
}

async function main(argv) {
    const arg = n => { const i = argv.indexOf(n); return i === -1 ? null : argv[i + 1]; };
    if (!arg("--zip") || !arg("--version") || !arg("--item") || !arg("--out")) { console.error("usage: cwsPublish.mjs --zip F --version V --item ID --out F"); return 64; }
    const r = await (argv.includes("--ensure") ? cwsEnsure : cwsPublish)({ zip: arg("--zip"), version: arg("--version"), item: arg("--item"), env: process.env });
    r.line = cwsLine(r, arg("--version"));
    writeFileSync(arg("--out"), JSON.stringify(r, null, 2));
    console.log(r.line);
    return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(c => process.exit(c), e => { console.error(`cwsPublish: ${e?.message ?? e}`); process.exit(2); });
}
