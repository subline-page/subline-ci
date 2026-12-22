import type { IpcMainInvokeEvent } from "electron";

import { type CauseSources, readCauseSourcesSync } from "./causeSources";

import { type AppSignals, cachedAppVersionReader, readAppSignalsSync } from "./appSignals";
import {
    type FeedbackPostResult, fetchRelayChannels, fetchRelayCheckout, fetchRelayLink, fetchRelayLinkPoll, fetchRelayMoveFinish, fetchRelayMoveStart, fetchRelayPrefs, fetchRelayRedeem, fetchRelayStatus,
    isFunnelEvent, MOVE_TICKET_RE, getVersionSwitch, postCause, postEvent, postFeedback, postPatchHealth, type RelayChannelsResult, type RelayPrefsResult, type RelayStatus, fetchRelaySummary, type RelaySummaryResult, SUMMARY_MAX_JSON, setRelayAppSource, setRelayOsSource, osLabel, type StatusOptions, translateWithRelayDetailed,
    SEND_IN_FETCH_TIMEOUT_MS
} from "./engines/relay";
import { HttpError } from "./httpError";
import { type ElectronImageApi, writePngToClipboard } from "./imageClip";
import type { CheckGives, PlanAccess } from "./planAccess";
import type { ProviderRateLimit } from "./rateHint";
import { withRetry } from "./retry";
import { askHelperForUpdate as askHelper, type AskResult } from "./helperKick";
import { upgradeHelper } from "./helperUpgrade";
import { readStagedBuildIdSync, readStagedUpdateSync, readStagedVersionSync } from "./stagedBuild";
import type { StagedUpdate } from "./updateNotice";
import { isBuildId } from "./statusShape";
import { type LaunchApp, noteLaunchWhenPrimary, noteRendererStarted as noteRendererStartedOnDisk, writeStatusBeacon } from "./statusFile";
import type { BatchRequest, EngineId, Result } from "./types";

/**
 * Field test F3: mark this launch's start in status.json, keeping the last
 * launch's record, so a launch that crashes before Subline loads in Discord's
 * window still leaves a trace. Vencord loads this module in Discord's MAIN
 * process at startup, before Discord's single-instance check, so the record
 * waits until this process is the Discord that stays (noteLaunchWhenPrimary):
 * a second launch that hands over and quits records nothing. Only in
 * Electron's main process (never in a test or any other Node process), never
 * throws, never delays startup, and NOT an export: every export of this file
 * becomes an IPC handler.
 *
 * 0.2.8: the same place names the desktop app on every relay request
 * (`x-subline-app`, engines/relay.ts), from app-version.json. Only here:
 * a test or the browser add-on's background (which names itself) never reads
 * Subline's folder for it. Setting it reads nothing; the first relay request
 * does, at most once every 10 minutes after that.
 *
 * 0.2.14: the same place names the OS (`x-subline-os`: mac, win, linux or
 * other), from process.platform, read once here.
 */
if (typeof process !== "undefined" && process.versions?.electron !== undefined && (process as { type?: string }).type === "browser") {
    setRelayAppSource(cachedAppVersionReader());
    const os = osLabel(process.platform);
    setRelayOsSource(() => os);
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        noteLaunchWhenPrimary((require("electron") as { app: LaunchApp }).app);
    } catch {
        // No launch record this time. Discord starts all the same.
    }
}

export type NativeResponse =
    | {
        ok: true;
        results: Result[];
        /**
         * What the PROVIDER said about our remaining allowance, when the
         * provider says anything at all (see rateHint.ts's
         * rateLimitFromHeaders — today that is Groq alone; Gemini and Claude
         * report nothing and leave this undefined).
         *
         * Takes the same route as `retryAfterMs` and `quotaLimitPerMinute`
         * below, and exists for the same reason: the engine is the only code
         * that ever sees a Response, so a number not carried here is a number
         * parsed and discarded. What is new is WHEN it arrives — those two are
         * salvage from a rejection, this rides on a SUCCESS, which is what
         * lets the renderer's quota indicator report the provider's own
         * remaining count instead of only ever the plugin's internal guess.
         */
        providerRateLimit?: ProviderRateLimit;
        /**
         * The per-minute CEILING the provider states for this credential, on
         * a success — today the relay alone (`rpmLimit`: 20 on a free code,
         * 60 on a paid one). Same name as the 429 field below because it is
         * the same fact and feeds the same retune (tuneRateGateToObservedLimit);
         * arriving on a success is what lets the gate reach the relay's real
         * rate without ever having to hit a 429 to learn it.
         */
        quotaLimitPerMinute?: number;
        /**
         * The TASTE tier's daily count, as the relay stated it on this
         * success: `quotaUsed` previews spent today out of `quotaCap` (five).
         *
         * Same route and same reason as `quotaLimitPerMinute` above — the
         * engine is the only code that ever sees a Response — but a different
         * consumer: this is what the ⚡ button reads to say "2 of 3 left
         * today" to a free install. Undefined for every other engine, and for
         * a paid code, which has no daily count worth showing.
         */
        quotaUsed?: number;
        quotaCap?: number;
        /** The relay's own clock on this success (v0.1.6 clients only). */
        serverNow?: number;
    }
    | {
        ok: false;
        error: string;
        retryAfterMs?: number;
        quotaLimitPerMinute?: number;
        /**
         * The model a 429 said the quota was enforced against, when it said
         * so. Purely diagnostic: the renderer uses it to tell the user THIS
         * MODEL is unavailable on their key rather than "you are rate
         * limited". See rateHint.ts's modelFromGeminiBody.
         */
        quotaModel?: string;
        /** The relay's clock on this refusal, when it stated one. */
        serverNow?: number;
        /**
         * The relay's own error word ("ai_required", "not_activated",
         * "device_limit"...), when the relay refused. Lets the renderer tell an
         * entitlement refusal from a network fault without parsing text.
         */
        errorCode?: string;
    };

/**
 * What one engine call produced: the translations, plus anything the provider
 * volunteered about our remaining allowance.
 *
 * A UNIFORM shape for all four engines, even though only Groq ever fills the
 * second field. The alternative — dispatching to functions with two different
 * return types — would put a `typeof`/shape test in the retry path, which is
 * precisely where a mistake becomes "the batch silently returned nothing".
 */
interface EngineOutcome {
    results: Result[];
    rateLimit?: ProviderRateLimit;
    /** The per-minute ceiling the provider stated on this success (the relay's `rpmLimit`). */
    statedLimitPerMinute?: number;
    /** The relay's taste-tier daily count on this success (`used`/`cap`). */
    quotaUsed?: number;
    quotaCap?: number;
    serverNow?: number;
}

/**
 * Both engines report transport failures as `<engine>: HTTP <status>`.
 * One shared, strict extractor so the retry decision and the rate-limit
 * signal can never disagree about what a message means.
 */
function httpStatus(msg: string): number | undefined {
    const m = /\bHTTP (\d{3})\b/.exec(msg);
    return m ? Number(m[1]) : undefined;
}

/**
 * The `error` string below crosses the IPC boundary into the renderer, where it
 * may be logged or displayed. It is whatever an engine threw, so nothing
 * structurally stops a key ending up in it — today's engines are clean, but a
 * future one, or a dependency's error, need not be. Redact defensively.
 *
 * split/join rather than a regex: the key is arbitrary user input and must not
 * be interpreted as a pattern.
 *
 * No-op for an unset key. The blank check is `trim()`, not `length`: a
 * caller may pass "", and a whitespace-only key is not a secret but WOULD otherwise
 * be a live separator — scrubbing on "   " would replace every three-space run
 * in an unrelated message with [redacted]. Guarding on length alone leaves that
 * hole open; splitting on "" would shred the message into single characters.
 * A trimmed-blank key redacts nothing. Any other key, however short, is
 * redacted in full — mangling a diagnostic beats leaking a credential, and the
 * raw (untrimmed) value is what the header carries, so that is what we match.
 */
function scrubKey(message: string, apiKey: string): string {
    if (apiKey.trim().length === 0) return message;
    return message.split(apiKey).join("[redacted]");
}

/** 4xx failures repeat identically on retry; 429 and everything else may not. */
function isRetryable(err: unknown): boolean {
    const msg = err instanceof Error ? err.message : String(err);
    const status = httpStatus(msg);
    if (status === undefined) return true; // network/parse error — one retry is worthwhile
    // A 429 is NOT retried here: it is a guaranteed second failure at double
    // the cost. The API states how
    // long to wait and it is far longer than any delay worth blocking an IPC
    // call for — 33s in one captured response, against this retry's 1s — so the
    // second attempt is rejected too, having consumed another request from the
    // very quota that is exhausted. Rate limiting is handled where it can be
    // handled properly: the renderer parks the engine for the interval the API
    // asked for, marks the messages as waiting, and asks again after it.
    if (status === 429) return false;
    return status < 400 || status >= 500;  // retry 5xx, never other 4xx
}

/**
 * The single dispatch point: engine id → engine call.
 *
 * 0.2.9 is AI only (spec decision 1): the relay is the one engine. Google and
 * the short-message judge are gone, and the bring-your-own-key engines
 * (Claude, Gemini, Groq) are refused here even if an old setting or a stale
 * caller names one: nothing may leave this computer for a provider the build
 * does not offer. The refusal is a 4xx-shaped error, so it is not retried.
 */
async function runEngine(
    engine: EngineId,
    req: BatchRequest,
    apiKey: string,
    install?: string
): Promise<EngineOutcome> {
    if (engine !== "relay") throw new HttpError(`${String(engine)}: HTTP 400 engine not available in this build`, 400);
    // The relay states the ceiling for this code on every success. A Send in
    // message waits SEND_IN_FETCH_TIMEOUT_MS at most: the reader's own wait
    // is 8 s, and the relay gives up on it (and gives it back) before that.
    const out = await translateWithRelayDetailed(req, apiKey, fetch, install, isSendIn(req) ? SEND_IN_FETCH_TIMEOUT_MS : undefined);
    return {
        results: out.results,
        statedLimitPerMinute: out.rpmLimit,
        quotaUsed: out.used,
        quotaCap: out.cap,
        serverNow: out.serverNow
    };
}

/** A Send in message (index.tsx translateOutgoing): one message the reader typed. */
function isSendIn(req: BatchRequest): boolean {
    return (req as { sendIn?: unknown; }).sendIn === true;
}

/**
 * One ✦ batch, from the renderer. `apiKey` is the relay credential (the saved
 * code, or the install bearer when there is none).
 *
 * `_model` and `_debug` are no longer read (they served the
 * bring-your-own-key engines). They stay in the signature because the IPC
 * call and the browser add-on's bridge pass arguments by position, and the
 * install bearer comes after them.
 */
export async function translateBatch(
    _: IpcMainInvokeEvent,
    engine: EngineId,
    apiKey: string,
    reqJson: string,
    _model?: string,
    _debug = false,
    // The install bearer ("free_<hex>"), sent to the relay as x-subline-install
    // so it can apply the 3-computer limit.
    install?: string
): Promise<NativeResponse> {
    let req: BatchRequest;
    try {
        req = JSON.parse(reqJson) as BatchRequest;
    } catch {
        return { ok: false, error: "bad request payload" };
    }

    try {
        // A Send in message is never retried here: the first request may
        // have reached the relay and been counted, and the reader's wait is
        // over before a retry would answer. "Try again" is the only retry.
        const outcome = await withRetry(
            () => runEngine(engine, req, apiKey, install),
            { retries: isSendIn(req) ? 0 : 1, delayMs: 1000, shouldRetry: isRetryable }
        );
        // `providerRateLimit` stays undefined: the relay reports no
        // provider count of its own (it states `rpmLimit` instead).
        return {
            ok: true,
            results: outcome.results,
            providerRateLimit: outcome.rateLimit,
            quotaLimitPerMinute: outcome.statedLimitPerMinute,
            quotaUsed: outcome.quotaUsed,
            quotaCap: outcome.quotaCap,
            serverNow: outcome.serverNow
        };
    } catch (err) {
        const raw = err instanceof Error ? err.message : "unknown error";
        // Surface rate limiting so the renderer can pause the queue. Extracted
        // from the RAW message, exactly as isRetryable saw it. Reading it off
        // the scrubbed string instead would let a degenerate key (one that
        // happens to contain "HTTP 429", or a substring of it) rewrite the
        // status out from under this check and desync the two decisions.
        // Scrubbing happens afterwards, and only for the value that leaves.
        //
        // The engine may have parsed the API's own retry hint (a `Retry-After`
        // header, or Gemini's RetryInfo body — see rateHint.ts) onto the error
        // as `retryAfterMs` (see httpError.ts). Prefer that real number over
        // the guessed 30s constant; fall back to the constant only when the
        // engine had no hint to offer.
        const rateLimited = httpStatus(raw) === 429;
        const hinted = (err as { retryAfterMs?: unknown })?.retryAfterMs;
        // A 503 that names its own wait (the relay's off switch, or the
        // provider's limit) keeps it too, so the renderer waits as long as asked.
        const retryAfterMs = rateLimited
            ? (typeof hinted === "number" ? hinted : 30_000)
            : (typeof hinted === "number" && hinted > 0 ? hinted : undefined);

        // The quota the API says it just enforced, when it said so (see
        // rateHint.ts). Unlike retryAfterMs there is NO default: the renderer
        // retunes its rate gate from this, and inventing a ceiling would be
        // worse than keeping the one it already has.
        const limit = (err as { quotaLimitPerMinute?: unknown })?.quotaLimitPerMinute;
        const quotaLimitPerMinute = rateLimited && typeof limit === "number" && limit > 0
            ? limit
            : undefined;

        // The model the 429 named, when it named one (see rateHint.ts). Like
        // the quota there is no default — "no model stated" must stay
        // distinguishable from a named one, because the renderer says something
        // materially different in each case. Scrubbed on the same principle as
        // `error`: it is engine-supplied text on its way to the renderer.
        const named = (err as { quotaModel?: unknown })?.quotaModel;
        const quotaModel = rateLimited && typeof named === "string" && named !== ""
            ? scrubKey(named, apiKey)
            : undefined;

        const serverNow = (err as { serverNow?: unknown })?.serverNow;
        const errorCode = (err as { errorCode?: unknown })?.errorCode;
        return {
            ok: false,
            error: scrubKey(raw, apiKey),
            retryAfterMs,
            quotaLimitPerMinute,
            quotaModel,
            ...(typeof serverNow === "number" ? { serverNow } : {}),
            ...(typeof errorCode === "string" ? { errorCode } : {})
        };
    }
}

export type RelayStatusResponse =
    | {
        ok: true; plan: string; used: number; cap: number; serverNow?: number;
        purchase?: { code: string; plan: string };
        /* v2: present together when the relay speaks the paid-only model. */
        automatic?: boolean; ai?: boolean; aiUntil?: number; code?: string;
        previews?: { used: number; cap: number }; token?: string; tokenExpiresAt?: number;
        deadCode?: string; grant?: "early"; check?: { valid: boolean; automatic: boolean; ai: boolean; gives?: CheckGives };
        /* 0.2.9: the plan state (planAccess.ts), and "the link stands, the plan could not be read". */
        access?: PlanAccess; accessUnknown?: boolean;
        /* API 3: whether this install's account is linked to a Discord account (absent: not stated). */
        linked?: boolean;
        /* A link answer only: the saved code was left out, and why. */
        codeRefused?: "code_on_other_account" | "code_in_use";
        /* A link answer only: that code is one this account moved away itself (Move my plan). */
        codeMoved?: boolean;
        /* API 3, not linked: a prior payer, whose plan keeps working until it links (the Link bar). */
        mustLink?: boolean;
        /* API 3, not linked: a purchase was started on this install (0.2.7); a link asks the account confirm first. */
        pendingPurchase?: boolean;
        /* A Move my plan answer: the plan moved into this account. */
        moved?: boolean;
        /* The owner's off switch (absent: not stated, keep the last list). */
        off?: string[];
    }
    | RelayRefusal;

/**
 * A failed relay call. `status` is the relay's HTTP status when it answered;
 * `until` (YYYY-MM-DD) comes with move_too_soon, `triesLeft` with pair_wrong,
 * and `moved` with a key this account moved away itself.
 */
export type RelayRefusal = { ok: false; error: string; errorCode?: string; status?: number; until?: string; triesLeft?: number; moved?: true; };

/** One poll of the browser fallback: still waiting, the pairing code is needed, or the link answer. */
export type RelayLinkPollResponse = { ok: true; waiting: "pending" | "pair_needed"; } | RelayStatusResponse;

/** The move ticket from /v1/move/start, or why not. */
export type RelayMoveStartResponse = { ok: true; ticket: string; expiresAt: number; } | RelayRefusal;

/**
 * `status` is the relay's HTTP status when it answered at all. Absent means
 * the request never got an answer (offline, DNS, timeout): the only case in
 * which the static checkout link may be tried.
 */
export type RelayCheckoutResponse = { ok: true; url: string } | { ok: false; error: string; errorCode?: string; status?: number };

export type RelayRedeemResponse = { ok: true; code: string } | { ok: false; error: string; errorCode?: string; status?: number };

/** The relay's error word, HTTP status and 0.2.8 details off a thrown HttpError, if it had them. */
function errorCodeOf(err: unknown): { errorCode?: string; status?: number; until?: string; triesLeft?: number; moved?: true } {
    const c = (err as { errorCode?: unknown })?.errorCode;
    const s = err instanceof HttpError ? err.status : undefined;
    const until = (err as { until?: unknown })?.until;
    const triesLeft = (err as { triesLeft?: unknown })?.triesLeft;
    return {
        ...(typeof c === "string" ? { errorCode: c } : {}),
        ...(typeof s === "number" && s > 0 ? { status: s } : {}),
        ...(typeof until === "string" ? { until } : {}),
        ...(typeof triesLeft === "number" ? { triesLeft } : {}),
        ...((err as { moved?: unknown })?.moved === true ? { moved: true as const } : {})
    };
}

/**
 * Redeem a promo code for this install (/v1/redeem). Never throws: a failure
 * is { ok: false } with the relay's error word when it gave one, and the
 * renderer turns that into the one sentence the reader sees.
 */
export async function relayRedeem(
    _: IpcMainInvokeEvent,
    install: string,
    promo: string
): Promise<RelayRedeemResponse> {
    try {
        return { ok: true, code: await fetchRelayRedeem(install, promo, fetch) };
    } catch (err) {
        const raw = err instanceof Error ? err.message : "unknown error";
        return { ok: false, error: scrubKey(raw, install), ...errorCodeOf(err) };
    }
}

/**
 * Ask the relay for a checkout URL for this install (see checkout.ts). Same
 * channel and same scrubbing as relayStatus. Never throws: any failure is
 * { ok: false } and the renderer opens the static checkout link instead.
 */
export async function relayCheckout(
    _: IpcMainInvokeEvent,
    code: string,
    plan: string,
    install?: string
): Promise<RelayCheckoutResponse> {
    if (plan !== "automatic" && plan !== "monthly" && plan !== "annual" && plan !== "lifetime") return { ok: false, error: "unknown plan" };
    try {
        return { ok: true, url: await fetchRelayCheckout(code, plan, fetch, undefined, install) };
    } catch (err) {
        const raw = err instanceof Error ? err.message : "unknown error";
        return { ok: false, error: scrubKey(install ? scrubKey(raw, install) : raw, code), ...errorCodeOf(err) };
    }
}

/**
 * Today's taste count for one credential, read without spending one.
 *
 * Here for the same reason `translateBatch` is: THE RENDERER DOES NO NETWORK
 * for the relay, so the one place that holds a bearer and calls fetch is this
 * file. The credential is scrubbed out of any error on the way back, exactly as
 * `translateBatch` scrubs an API key — an install id is not a secret in the way
 * a key is, but it is the one identifier the taste tier sends and it has no
 * business in a log.
 *
 * Never throws: an unreachable status endpoint means "count unknown", and the
 * renderer treats unknown as "tastes may still be available" rather than taking
 * a paid install's plan away over a transient network fault.
 */
export async function relayStatus(
    _: IpcMainInvokeEvent,
    code: string,
    install?: string,
    options?: StatusOptions
): Promise<RelayStatusResponse> {
    try {
        const status = await fetchRelayStatus(code, fetch, install, {
            prior: options?.prior === true,
            check: options?.check === true
        });
        return statusResponseFrom(status);
    } catch (err) {
        const raw = err instanceof Error ? err.message : "unknown error";
        return { ok: false, error: scrubKey(install ? scrubKey(raw, install) : raw, code), ...errorCodeOf(err) };
    }
}

/** A parsed status answer as it crosses IPC: only the fields the relay stated. */
function statusResponseFrom(status: RelayStatus): RelayStatusResponse {
    const out: RelayStatusResponse = { ok: true, plan: status.plan, used: status.used, cap: status.cap };
    if (status.serverNow !== undefined) out.serverNow = status.serverNow;
    if (status.purchase !== undefined) out.purchase = status.purchase;
    if (status.automatic !== undefined) {
        out.automatic = status.automatic;
        out.ai = status.ai === true;
        if (status.aiUntil !== undefined) out.aiUntil = status.aiUntil;
        if (status.code !== undefined) out.code = status.code;
        if (status.previews !== undefined) out.previews = status.previews;
        if (status.token !== undefined) out.token = status.token;
        if (status.tokenExpiresAt !== undefined) out.tokenExpiresAt = status.tokenExpiresAt;
        if (status.deadCode !== undefined) out.deadCode = status.deadCode;
        if (status.grant !== undefined) out.grant = status.grant;
        if (status.check !== undefined) out.check = status.check;
        if (status.linked !== undefined) out.linked = status.linked;
        if (status.codeRefused !== undefined) out.codeRefused = status.codeRefused;
        if (status.codeMoved === true) out.codeMoved = true;
        if (status.mustLink === true) out.mustLink = true;
        if (status.pendingPurchase === true) out.pendingPurchase = true;
        if (status.moved === true) out.moved = true;
        if (status.access !== undefined) out.access = status.access;
        if (status.accessUnknown === true) out.accessUnknown = true;
    }
    if (status.off !== undefined) out.off = [...status.off];
    return out;
}

/** The longest OAuth code accepted for /v1/link. Discord's are about 30 characters. */
const LINK_CODE_MAX = 512;
/** A Discord account id (a snowflake): what `expect` must be. The relay refuses anything else. */
const SNOWFLAKE_RE = /^[1-9][0-9]{16,19}$/;
/** The browser fallback's state, as the relay accepts it. */
const LINK_STATE_RE = /^[A-Za-z0-9_-]{32,128}$/;
/** The pairing code the browser page shows: 6 digits (spaces typed with it are dropped). */
const PAIR_RE = /^[0-9]{6}$/;

const isString = (v: unknown): v is string => typeof v === "string";

/** `raw` with every secret in `secrets` replaced (credential, install, code, account id, state, ticket). */
function scrubAll(raw: string, secrets: unknown[]): string {
    let out = raw;
    for (const secret of secrets) if (typeof secret === "string") out = scrubKey(out, secret);
    return out;
}

/** A thrown error as the renderer gets it: its word and details, every secret scrubbed. */
function refusalFrom(err: unknown, secrets: unknown[]): RelayRefusal {
    const raw = err instanceof Error ? err.message : "unknown error";
    return { ok: false, error: scrubAll(raw, secrets), ...errorCodeOf(err) };
}

/**
 * Link this install's account to the Discord account that authorized `code`
 * (POST /v1/link, see link.ts). `expect` is the signed-in Discord account's id:
 * the relay binds nothing unless Discord authorized that same account (0.2.8,
 * EVERY BIND NAMES THE ACCOUNT). Here for the reason relayStatus is: the
 * renderer does no network for the relay. The answer is a status answer, so
 * the renderer takes it in exactly as it takes one. The Discord code, the
 * account id, the credential and the install id are scrubbed out of any
 * error. Never throws.
 */
export async function relayLink(
    _: IpcMainInvokeEvent,
    credential: string,
    install: string,
    code: string,
    expect: string
): Promise<RelayStatusResponse> {
    if (!isString(credential) || !isString(install) || !isString(code) || code === "" || code.length > LINK_CODE_MAX
        || !isString(expect) || !SNOWFLAKE_RE.test(expect)) {
        return { ok: false, error: "bad link request" };
    }
    try {
        return statusResponseFrom(await fetchRelayLink(credential, install, code, expect, fetch));
    } catch (err) {
        return refusalFrom(err, [code, expect, install, credential]);
    }
}

/**
 * One poll of the browser fallback (POST /v1/link/poll, linkFallback.ts):
 * still waiting, the pairing code is needed, or the link answer (a status
 * answer). `pair` is the code the browser page showed, as typed (spaces are
 * dropped); `ticket` finishes a move instead of a plain link. Never throws.
 */
export async function relayLinkPoll(
    _: IpcMainInvokeEvent,
    credential: string,
    install: string,
    state: string,
    expect: string,
    pair?: string,
    ticket?: string
): Promise<RelayLinkPollResponse> {
    const typed = isString(pair) ? pair.replace(/\s+/g, "") : undefined;
    if (!isString(credential) || !isString(install) || !isString(state) || !LINK_STATE_RE.test(state)
        || !isString(expect) || !SNOWFLAKE_RE.test(expect)
        || (pair !== undefined && (typed === undefined || !PAIR_RE.test(typed)))
        || (ticket !== undefined && (!isString(ticket) || !MOVE_TICKET_RE.test(ticket)))) {
        return { ok: false, error: "bad poll request" };
    }
    try {
        const out = await fetchRelayLinkPoll(credential, install, {
            state, expect, ...(typed !== undefined ? { pair: typed } : {}), ...(ticket !== undefined ? { ticket } : {})
        }, fetch);
        if (out.kind !== "linked") return { ok: true, waiting: out.kind };
        return statusResponseFrom(out.status);
    } catch (err) {
        return refusalFrom(err, [state, expect, ticket, install, credential]);
    }
}

/**
 * Move my plan, first step (POST /v1/move/start), from a linked computer of
 * the account that holds the plan: a one-time ticket for the new account's
 * Authorize. Never throws.
 */
export async function relayMoveStart(_: IpcMainInvokeEvent, credential: string, install: string): Promise<RelayMoveStartResponse> {
    if (!isString(credential) || !isString(install)) return { ok: false, error: "bad move request" };
    try {
        const out = await fetchRelayMoveStart(credential, install, fetch);
        return { ok: true, ticket: out.ticket, expiresAt: out.expiresAt };
    } catch (err) {
        return refusalFrom(err, [install, credential]);
    }
}

/**
 * Move my plan, last step (POST /v1/move/finish), from the new account after
 * its Authorize: the ticket, Discord's code and the signed-in account's id.
 * The answer is a status answer (plus `moved`). Never throws.
 */
export async function relayMoveFinish(
    _: IpcMainInvokeEvent,
    credential: string,
    install: string,
    ticket: string,
    code: string,
    expect: string
): Promise<RelayStatusResponse> {
    if (!isString(credential) || !isString(install) || !isString(ticket) || !MOVE_TICKET_RE.test(ticket)
        || !isString(code) || code === "" || code.length > LINK_CODE_MAX || !isString(expect) || !SNOWFLAKE_RE.test(expect)) {
        return { ok: false, error: "bad move request" };
    }
    try {
        return statusResponseFrom(await fetchRelayMoveFinish(credential, install, ticket, code, expect, fetch));
    } catch (err) {
        return refusalFrom(err, [ticket, code, expect, install, credential]);
    }
}

/**
 * Write the status beacon (see statusFile.ts / statusShape.ts).
 *
 * Here, and not in a module of its own, because THE RENDERER CANNOT WRITE
 * FILES and this file is already the plugin's answer to that: Vencord exposes
 * every export of `native.ts` on `VencordNative.pluginHelpers.VcTranslate`, so
 * `translateBatch` and this share one mechanism, one lifetime and one
 * permission story. A second channel (a preload, a stray ipcMain.handle) would
 * be a second thing to keep working across Vencord updates for no gain.
 *
 * `json` is a serialised beacon and is treated as untrusted: `writeStatusBeacon`
 * rebuilds it from whitelisted, type-checked fields before anything reaches
 * disk. That is deliberate — it is what makes spec §7's "never message text"
 * a property of the writer rather than a promise made by the caller.
 *
 * Returns whether the write landed, and never throws: a beacon is diagnostics,
 * and diagnostics must not become a new way for translation to fail.
 */
export async function reportStatus(_: IpcMainInvokeEvent, json: string): Promise<boolean> {
    return writeStatusBeacon(json);
}

/**
 * Subline's code is running in Discord's window (0.2.15): the main process
 * stamps `rendererAt` into status.json (statusFile.ts noteRendererStarted).
 * The renderer calls it once, when the plugin's module loads, before any
 * login. Never throws; the answer is for nothing but the caller's log.
 */
export async function noteRendererStarted(_: IpcMainInvokeEvent): Promise<boolean> {
    return noteRendererStartedOnDisk();
}

/**
 * The build id of the mod bundle staged on disk (see stagedBuild.ts), or null.
 *
 * Same channel and same "never throws" contract as `reportStatus`: the
 * renderer cannot read files, so it asks the main process. The renderer
 * compares the answer against its compiled BUILD_ID to notice that the helper
 * has installed a newer build than the one currently running (updateNotice.ts).
 */
export async function readStagedBuildId(_: IpcMainInvokeEvent): Promise<string | null> {
    return readStagedBuildIdSync();
}

/**
 * The version of the mod bundle staged on disk (see stagedBuild.ts), or null.
 * The restart notice links to that version's release notes (updateNotice.ts).
 * Never throws.
 */
export async function readStagedVersion(_: IpcMainInvokeEvent): Promise<string | null> {
    return readStagedVersionSync();
}

/**
 * The staged bundle's build id, version and restartFor in one read (see
 * stagedBuild.ts), or null. What the restart decision reads (updateNotice.ts:
 * quiet unless this Subline is broken here). Never throws.
 */
export async function readStagedUpdate(_: IpcMainInvokeEvent): Promise<StagedUpdate | null> {
    return readStagedUpdateSync();
}

/**
 * Ask the background helper for a newer build now, when the release feed has
 * one (helperKick.ts). The renderer calls this every few minutes; the answer
 * is for its log only. Never throws.
 */
export async function askHelperForUpdate(_: IpcMainInvokeEvent, buildId: unknown, pluginVersion: unknown): Promise<AskResult> {
    // THE GUARD for old computers (helperUpgrade.ts): with the same few-minute
    // rhythm, make sure the registered helper is a guard (0.2.15+). In the
    // background, one at a time; the ask below never waits for it.
    try { void upgradeHelper().catch(() => undefined); } catch { /* never */ }
    // The renderer says which build it is: the main process states no
    // identity of its own (the build stamp lives in renderer.js only).
    if (typeof buildId !== "string" || !isBuildId(buildId)) return "unreachable";
    if (typeof pluginVersion !== "string" || !/^\d+(\.\d+)*$/.test(pluginVersion)) return "unreachable";
    try {
        return await askHelper({ buildId, pluginVersion }, () => readStagedBuildIdSync());
    } catch {
        return "unreachable";
    }
}

/**
 * Send a patch health report (see patchHealth.ts) for this install. Here for
 * the reason relayStatus is: the renderer does no network for the relay.
 * `json` is the renderer's report, which the relay validates strictly. Never
 * throws: true when the relay took it, "rejected" on a 400 (see
 * postPatchHealth), false on anything else.
 */
export async function relayPatchHealth(_: IpcMainInvokeEvent, install: string, json: string): Promise<boolean | "rejected"> {
    if (typeof install !== "string" || typeof json !== "string" || json.length > 8_192) return false;
    return postPatchHealth(install, json, fetch);
}

/**
 * Send a cause report (causeReport.ts) for this install. Here for the reason
 * relayStatus is. Never throws: "ok", "rejected" (400) or "later".
 */
export async function relayCause(_: IpcMainInvokeEvent, install: string, json: string): Promise<"ok" | "rejected" | "later"> {
    if (typeof install !== "string" || typeof json !== "string" || json.length > 16_384) return "rejected";
    return postCause(install, json, fetch);
}

/**
 * The local cause records (causeSources.ts), cleaned to codes and counts.
 * Main process only, like readAppSignals. Never throws.
 */
export async function readCauseSources(_: IpcMainInvokeEvent): Promise<CauseSources> {
    return readCauseSourcesSync();
}

/**
 * Is this Subline version switched off (engines/relay.ts getVersionSwitch)?
 * Here for the reason relayStatus is. Called by the boot guard's switch check
 * (desktop) and the add-on's content.js, even while Subline is off. Never
 * throws: true, false, or null when unknown.
 */
export async function relaySwitch(_: IpcMainInvokeEvent, app: string): Promise<boolean | null> {
    return getVersionSwitch(app, fetch);
}

/**
 * The largest feedback body the relay takes (relay/src/feedback.ts
 * FEEDBACK_MAX_BODY). NOT exported: Vencord hands every export of this file to
 * ipcMain.handle, which throws at startup on anything that is not a function.
 */
const FEEDBACK_MAX_JSON = 49_152;

/**
 * Send what the reader chose to send from the feedback box (feedback.ts).
 * Here for the reason relayStatus is: the renderer does no network for the
 * relay. Only ever called from the box's Send button. Never throws.
 */
export async function relaySendFeedback(_: IpcMainInvokeEvent, install: string, json: string): Promise<FeedbackPostResult> {
    if (typeof install !== "string" || typeof json !== "string" || new TextEncoder().encode(json).length > FEEDBACK_MAX_JSON) {
        return { ok: false, error: "rejected" };
    }
    return postFeedback(install, json, fetch);
}

/**
 * Send one funnel step (events.ts) for the owner page. Here for the reason
 * relayStatus is: the renderer does no network for the relay. Only the known
 * names (engines/relay.ts FUNNEL_EVENTS) go out. Never throws: true when the
 * relay took it.
 */
export async function relayEvent(_: IpcMainInvokeEvent, credential: string, install: string, name: string): Promise<boolean> {
    if (!isString(credential) || !isString(install) || !isFunnelEvent(name)) return false;
    return postEvent(credential, install, name, fetch);
}

/**
 * Put the "Share translation" image (a PNG data URL) on the system clipboard
 * (imageClip.ts). Desktop only: the add-on copies in the page. Electron is
 * required here, at the call, never at load, so a test or the add-on's
 * background never loads it. Never throws: true when the image is on the
 * clipboard, and the reason in the main process's log when it is not.
 */
export async function copyImagePng(_: IpcMainInvokeEvent, dataUrl: string): Promise<boolean> {
    let electron: ElectronImageApi | null = null;
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const e = require("electron") as Partial<ElectronImageApi>;
        if (e?.clipboard && e?.nativeImage) electron = e as ElectronImageApi;
    } catch {
        electron = null;
    }
    const failure = writePngToClipboard(dataUrl, electron);
    if (failure !== null) console.warn(`[Subline] the share image was not copied: ${failure}`);
    return failure === null;
}

/**
 * What the installed Subline app says about itself (see appSignals.ts): its
 * version and whether its helper could not repair Discord. Same channel and
 * same "never throws" contract as `readStagedBuildId`. Read by appNotice.ts.
 */
export async function readAppSignals(_: IpcMainInvokeEvent): Promise<AppSignals> {
    return readAppSignalsSync();
}

/** The largest channels POST the renderer may send (the relay takes 8 KB). */
const CHANNELS_MAX_JSON = 8_192;

/**
 * The 🌐 choices of a linked account (GET /v1/channels without `json`, POST
 * with it). Here for the reason relayStatus is: the renderer does no network
 * for the relay. Never throws.
 */
export async function relayChannels(_: IpcMainInvokeEvent, credential: string, install: string, json?: string): Promise<RelayChannelsResult> {
    if (!isString(credential) || !isString(install)) return { ok: false, error: "rejected" };
    if (json !== undefined && (typeof json !== "string" || new TextEncoder().encode(json).length > CHANNELS_MAX_JSON)) return { ok: false, error: "rejected" };
    return fetchRelayChannels(credential, install, json, fetch);
}

/**
 * A chat summary (chatSummary.ts, relay POST /v1/summary). Here for the
 * reason relayStatus is: the renderer does no network for the relay. Only
 * ever called from the summary bar's Summarize. Never throws.
 */
export async function relaySummary(_: IpcMainInvokeEvent, credential: string, install: string, json: string): Promise<RelaySummaryResult> {
    if (!isString(credential) || !isString(install) || typeof json !== "string" || new TextEncoder().encode(json).length > SUMMARY_MAX_JSON) {
        return { ok: false, error: "rejected" };
    }
    return fetchRelaySummary(credential, install, json, fetch);
}

/** The largest prefs POST the renderer may send (the relay takes 4 KB). */
const PREFS_MAX_JSON = 4_096;

/**
 * The Subline settings of a linked account (GET /v1/prefs without `json`,
 * POST with it). Same reason and same contract as relayChannels. Never throws.
 */
export async function relayPrefs(_: IpcMainInvokeEvent, credential: string, install: string, json?: string): Promise<RelayPrefsResult> {
    if (!isString(credential) || !isString(install)) return { ok: false, error: "rejected" };
    if (json !== undefined && (typeof json !== "string" || new TextEncoder().encode(json).length > PREFS_MAX_JSON)) return { ok: false, error: "rejected" };
    return fetchRelayPrefs(credential, install, json, fetch);
}
