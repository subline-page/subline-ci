/**
 * Stand-in for Vencord's `@api/Notices`, aliased in vitest.config.ts.
 *
 * Models the shipped behaviour: Vencord 1.15.18+ (src/api/Notices.tsx at
 * main 4611397 and later) with the build's fix to dismissNotice and
 * popNotice (installer/scripts/vencordRewrites.mjs UPSTREAM_PATCH_FIXES),
 * and Discord's NoticeStore with NoticesAPI's patches:
 *  - one FIFO queue of Notice objects { id, type: "VencordNotice", message,
 *    buttonText, callback }; `currentNotice` is the one shown, or undefined;
 *  - `onScreen` is what Discord's notice bar shows (its store's notice);
 *  - NOTICE_DISMISS while the bar shows a Vencord notice takes it down and
 *    shows the next (NoticesAPI's patch); a Discord notice is dismissed only
 *    by its own id (or with no id);
 *  - `popNotice()` (async) takes the current notice down; the next one shows
 *    within the same dispatch, so the state is current when it returns.
 * installer/tests/noticesFix.test.ts runs the real upstream file (fixed) on
 * Discord's real store handlers; this stub follows what that proves.
 * `userDismiss()` is the notice's X: Vencord's close button calls popNotice.
 *
 * `shownNotices` is a live view of what is present (current first, then the
 * queue), so a test can count and press notices.
 */

export const VENCORD_NOTICE_TYPE = "VencordNotice";

export interface Notice {
    id: string;
    type: string;
    color?: string;
    message: unknown;
    buttonText: unknown;
    callback(event?: unknown): void;
}

export interface ShownNotice {
    message: unknown;
    buttonText: string;
    onOkClick: () => void;
}

export const noticesQueue: Notice[] = [];
export let currentNotice: Notice | undefined = undefined;

/** What Discord's notice bar shows: a Vencord notice, one of Discord's own, or nothing. */
export let onScreen: { id: string; type: string; } | null = null;

let ids = 0;
let legacy = 0;

/** How many notices came through the deprecated three-argument showNotice. */
export const legacyShows = (): number => legacy;

export function nextNotice(): void {
    currentNotice = noticesQueue.shift();
    // NOTICE_SHOW
    if (currentNotice) onScreen = currentNotice;
}

const view = (): ShownNotice[] =>
    [currentNotice, ...noticesQueue]
        .filter((e): e is Notice => e !== undefined)
        .map(e => ({ message: e.message, buttonText: e.buttonText as string, onOkClick: () => e.callback() }));

export const shownNotices: ShownNotice[] = new Proxy([] as ShownNotice[], {
    get(_target, key) {
        const v = view();
        const value = (v as any)[key];
        return typeof value === "function" ? value.bind(v) : value;
    }
});

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null && !Array.isArray(v);

export function showNotice(notice: Omit<Notice, "id" | "type">): void;
/** @deprecated as upstream: showNotice({ message, buttonText, callback }) */
export function showNotice(message: unknown, buttonText: string, onOkClick: () => void): void;
export function showNotice(messageOrNotice: unknown, buttonText?: string, onOkClick?: () => void): void {
    const notice = isObject(messageOrNotice) && "message" in messageOrNotice
        ? messageOrNotice as Omit<Notice, "id" | "type">
        : (legacy++, { message: messageOrNotice, buttonText: buttonText!, callback: onOkClick! });
    noticesQueue.push({ id: `notice-${++ids}`, ...notice, type: VENCORD_NOTICE_TYPE });
    if (!currentNotice) nextNotice();
}

/** NOTICE_DISMISS in Discord's NoticeStore, with NoticesAPI's patch. */
function storeDismiss(id: string | undefined): void {
    if (onScreen?.type === VENCORD_NOTICE_TYPE) {
        onScreen = null;
        nextNotice();
        return;
    }
    if (onScreen !== null && (id === undefined || id === onScreen.id)) onScreen = null;
}

export function dismissNotice(notice?: Pick<Notice, "id" | "type">): Promise<void> {
    storeDismiss(notice?.id);
    return Promise.resolve();
}

export async function popNotice(): Promise<void> {
    const notice = currentNotice;
    if (notice) {
        try {
            await dismissNotice(notice);
        } finally {
            if (currentNotice === notice) nextNotice();
        }
        return;
    }
    nextNotice();
}

/** The reader closes the notice on screen with its X: Vencord's close button calls popNotice, no callback runs. */
export function userDismiss(): void {
    void popNotice();
}

/** Discord shows one of its own notices in the bar (its own NOTICE_SHOW): Vencord's current one is hidden, not gone. */
export function discordShows(notice: { id: string; type: string; }): void {
    onScreen = notice;
}

export function __resetNotices(): void {
    noticesQueue.length = 0;
    currentNotice = undefined;
    onScreen = null;
    legacy = 0;
}
