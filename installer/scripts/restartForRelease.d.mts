/** Types for scripts/restartForRelease.mjs, which the release scripts run as plain JavaScript. */
import type { RestartFor } from "../../src/userplugins/vcTranslate/restartFor.js";

export declare function restartForOfFeedText(text: string): RestartFor;
export declare function withRestartFor<T extends object>(feedDocument: T, restartFor: RestartFor | null | undefined): T & { restartFor?: RestartFor };
export declare function stampRestartFor(options: {
    modDir: string;
    version: string;
    channelsText?: string;
    baseFeedPath?: string | null;
    feedUrl: string;
    fetchImpl?: (url: string, init?: { redirect?: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
    log?: (message: string) => void;
    sleep?: (ms: number) => Promise<void>;
}): Promise<RestartFor>;
