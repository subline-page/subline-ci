/**
 * The guard's real ports (guard.ts, helper.ts GuardPorts): the report's POST,
 * the install id's scrambled form, the helper's random id, and whether the
 * user's Subline.app is still there (guardCopy.ts). Nothing here throws.
 */

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { readInstallId, vencordSettingsPathFor } from "../app/language.js";
import type { GuardReport } from "./guard.js";
import { GUARD_REPORT_URL, GUARD_SEND_TIMEOUT_MS } from "./guard.js";
import { guardCopyFacts } from "./guardCopy.js";
import type { GuardPorts } from "./helper.js";

export interface GuardPortsOptions {
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
    home: string;
    productDir: string | null;
    productVersion: string;
    /** The .app (macOS) this helper runs from, or null. */
    ownApp: string | null;
    fetchImpl: typeof fetch;
    /** Tests: another address. */
    url?: string;
}

/** First 16 hex of SHA-256. */
export function hash16(text: string): string {
    return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * The install id as the relay keys it: the first 16 hex of SHA-256 of the
 * bearer "free_<id>" (relay checkout.ts installHash). The id itself never
 * leaves the computer from the helper.
 */
export function installHashOf(installId: string | null): string | null {
    if (installId === null || !/^[0-9a-f]{32}$/.test(installId)) return null;
    return hash16(`free_${installId}`);
}

function readText(path: string): string | null {
    try {
        return readFileSync(path, "utf8");
    } catch {
        return null;
    }
}

export function createGuardPorts(o: GuardPortsOptions): GuardPorts {
    const facts = () => guardCopyFacts({
        platform: o.platform,
        home: o.home,
        productDir: o.productDir,
        ownApp: o.ownApp,
        exists: path => existsSync(path),
        readText
    });
    return {
        async send(report: GuardReport): Promise<boolean> {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), GUARD_SEND_TIMEOUT_MS);
            try {
                const res = await o.fetchImpl(o.url ?? GUARD_REPORT_URL, {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-subline-client": `helper/${o.productVersion}` },
                    body: JSON.stringify(report),
                    signal: controller.signal
                });
                return res.ok;
            } catch {
                return false;
            } finally {
                clearTimeout(timer);
            }
        },
        installHash(): string | null {
            try {
                return installHashOf(readInstallId(vencordSettingsPathFor(o.platform, o.env, o.home)));
            } catch {
                return null;
            }
        },
        randomId: () => randomBytes(16).toString("hex"),
        hash16,
        appPresent(): boolean | null {
            const f = facts();
            if (!f.runningFromCopy) return true;
            return f.installedApp !== null;
        },
        runningFromCopy: () => facts().runningFromCopy
    };
}
