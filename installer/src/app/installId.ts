/**
 * The install id: 32 lowercase hex, written into Vencord's settings
 * (`plugins.VcTranslate.installId`, see language.ts ensureInstallId) on a
 * fresh install. Every Discord account on this computer uses it until a
 * confirmed link binds it to one account (the plugin remembers which, as
 * `installBinding`); from then on the other accounts get fresh ids from the
 * plugin (spec 0.2.8, no takeover).
 *
 * The installer never sends it anywhere: it makes no relay call at all.
 */

import { randomBytes } from "node:crypto";

/** 32 lowercase hex: the install id without its `free_` prefix. */
export const INSTALL_ID_RE = /^[0-9a-f]{32}$/;

export function newInstallId(): string {
    return randomBytes(16).toString("hex");
}

export function isInstallId(value: unknown): value is string {
    return typeof value === "string" && INSTALL_ID_RE.test(value);
}
