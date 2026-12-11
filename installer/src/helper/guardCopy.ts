/**
 * THE GUARD COPY (macOS, 0.2.15): how an OLD computer gets the guard without a
 * reinstall.
 *
 * Helpers from 0.2.12 to 0.2.14 cannot update themselves. The 0.2.15 mod
 * reaches them through the feed, and from inside Discord it puts a checked
 * copy of the 0.2.15 Subline.app in Subline's own folder
 * (~/Library/Application Support/Subline/guard/Subline.app) and points the
 * LaunchAgent at it (plugin: helperUpgrade.ts). It does NOT touch
 * /Applications/Subline.app: Discord writing into another developer's app
 * bundle meets macOS App Management (a blocked write and a notification).
 * Creating a new bundle in a folder Subline owns does not.
 *
 * The copy is then the helper. It brings /Applications/Subline.app up to date
 * with its own app update (appUpdate.ts): Subline replacing Subline is the
 * same developer team, which App Management allows. Once the app there is at
 * least the copy's version, the LaunchAgent is pointed back at it and the next
 * helper run (from /Applications) removes the copy.
 *
 * The record `guard-copy.json` (written by the mod) names the user's own app.
 * When that app is gone (the Trash is how a Mac user uninstalls) the copy goes
 * dormant (guard.ts): it never brings Subline back.
 *
 * Pure but for the ports it is given. MUST match the plugin's helperUpgrade.ts
 * (GUARD_COPY_DIRNAME, GUARD_COPY_RECORD, the record's fields).
 */

import { join } from "node:path";

import { compareVersions } from "../patcher/compareVersions.js";

export const GUARD_COPY_DIRNAME = "guard";
export const GUARD_COPY_RECORD = "guard-copy.json";
export const GUARD_COPY_RECORD_FORMAT = 1;

/** Where the copy lives. */
export function guardCopyAppPath(productDir: string): string {
    return join(productDir, GUARD_COPY_DIRNAME, "Subline.app");
}

export function guardCopyRecordPath(productDir: string): string {
    return join(productDir, GUARD_COPY_RECORD);
}

export interface GuardCopyRecord {
    format: number;
    /** The user's own Subline.app when the copy was made (usually /Applications/Subline.app). */
    installedApp: string;
    /** The copy's version. */
    version: string;
    at: number;
}

/** The record, or null when missing or not one. Never throws. */
export function parseGuardCopyRecord(raw: string | null): GuardCopyRecord | null {
    if (raw === null) return null;
    try {
        const v = JSON.parse(raw) as Partial<GuardCopyRecord> | null;
        if (v === null || typeof v !== "object") return null;
        if (typeof v.installedApp !== "string" || !/\/Subline\.app$/.test(v.installedApp)) return null;
        if (typeof v.version !== "string" || !/^\d+\.\d+\.\d+$/.test(v.version)) return null;
        return {
            format: typeof v.format === "number" ? v.format : GUARD_COPY_RECORD_FORMAT,
            installedApp: v.installedApp,
            version: v.version,
            at: typeof v.at === "number" ? v.at : 0
        };
    } catch {
        return null;
    }
}

/** CFBundleShortVersionString from an Info.plist's XML text, or null. */
export function bundleVersionFromPlist(text: string | null): string | null {
    if (text === null) return null;
    const match = /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
    const version = match?.[1]?.trim() ?? "";
    return /^\d+\.\d+\.\d+$/.test(version) ? version : null;
}

export interface GuardCopyPorts {
    platform: NodeJS.Platform;
    home: string;
    productDir: string | null;
    /** The .app this process runs from (installedAppPathFor), or null. */
    ownApp: string | null;
    exists(path: string): boolean;
    readText(path: string): string | null;
}

export interface GuardCopyFacts {
    /** This helper runs from the guard copy. */
    runningFromCopy: boolean;
    /** The user's own Subline.app, when one is found; null when none is. */
    installedApp: string | null;
    /** Its version, or null. */
    installedVersion: string | null;
}

/**
 * Where the user's own Subline.app is, from the copy's point of view: the
 * one the record names, else the usual places. Never throws.
 */
export function guardCopyFacts(ports: GuardCopyPorts): GuardCopyFacts {
    const none: GuardCopyFacts = { runningFromCopy: false, installedApp: null, installedVersion: null };
    try {
        if (ports.platform !== "darwin" || ports.productDir === null || ports.ownApp === null) return none;
        if (ports.ownApp !== guardCopyAppPath(ports.productDir)) return none;
        const record = parseGuardCopyRecord(ports.readText(guardCopyRecordPath(ports.productDir)));
        const candidates = [
            ...(record === null ? [] : [record.installedApp]),
            "/Applications/Subline.app",
            join(ports.home, "Applications", "Subline.app")
        ];
        for (const candidate of candidates) {
            if (candidate === ports.ownApp || !ports.exists(join(candidate, "Contents", "MacOS", "Subline"))) continue;
            return {
                runningFromCopy: true,
                installedApp: candidate,
                installedVersion: bundleVersionFromPlist(ports.readText(join(candidate, "Contents", "Info.plist")))
            };
        }
        return { runningFromCopy: true, installedApp: null, installedVersion: null };
    } catch {
        return none;
    }
}

/**
 * The app the LaunchAgent should run: the user's own Subline.app once it is at
 * least this copy's version (the copy's job is done), else this app.
 */
export function registrationAppFor(facts: GuardCopyFacts, ownApp: string, ownVersion: string): string {
    if (!facts.runningFromCopy || facts.installedApp === null || facts.installedVersion === null) return ownApp;
    return compareVersions(facts.installedVersion, ownVersion) >= 0 ? facts.installedApp : ownApp;
}

/**
 * The copy to remove, or null: only from a helper that does NOT run from it,
 * only when the LaunchAgent does not name it (the switch back happened).
 */
export function staleGuardCopy(o: {
    platform: NodeJS.Platform;
    productDir: string | null;
    ownApp: string | null;
    registeredProgram: string | null;
    exists(path: string): boolean;
}): string | null {
    if (o.platform !== "darwin" || o.productDir === null || o.ownApp === null) return null;
    const copy = guardCopyAppPath(o.productDir);
    if (o.ownApp === copy || !o.exists(copy)) return null;
    if (o.registeredProgram === null || o.registeredProgram.startsWith(`${copy}/`)) return null;
    return copy;
}
