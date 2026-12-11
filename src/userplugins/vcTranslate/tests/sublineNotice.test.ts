import { beforeEach, describe, expect, it } from "vitest";

/**
 * sublineNotice.ts on Vencord 1.15.18+'s Notices (one object per notice,
 * async popNotice), worst case first: Subline never takes down a notice that
 * is not its own, the queue keeps its order, a notice put up while another
 * shows waits its turn, and what Discord's bar shows (onScreen) matches.
 */

import { forgetNotices, noticePresent, noticeShowing, putNotice, showLooseNotice, takeNotice } from "../sublineNotice";
import * as Notices from "./stubs/api-notices";

const { __resetNotices, noticesQueue, showNotice, userDismiss, VENCORD_NOTICE_TYPE } = Notices;

/** Another plugin's notice (Vencord's own, say). */
function other(message: string): () => void {
    const cb = () => { };
    showNotice({ message, buttonText: "OK", callback: cb });
    return cb;
}

const current = () => Notices.currentNotice?.message;
const screen = () => (Notices.onScreen as { message?: unknown; } | null)?.message ?? Notices.onScreen;
const queued = () => noticesQueue.map(n => n.message);

async function flush() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
    __resetNotices();
    forgetNotices();
});

describe("Subline's notices on Vencord's object notices", () => {
    it("never takes down another notice: ours queued behind it is taken out of the queue only", async () => {
        other("Vencord: restart to apply");
        putNotice("checking", "Checking your plan", "OK", () => { });
        expect(current()).toBe("Vencord: restart to apply");
        expect(queued()).toEqual(["Checking your plan"]);

        takeNotice("checking");
        await flush();
        expect(current()).toBe("Vencord: restart to apply");
        expect(screen()).toBe("Vencord: restart to apply");
        expect(queued()).toEqual([]);
    });

    it("a slot with nothing up, or already closed by hand, touches nothing", async () => {
        other("A");
        takeNotice("activation");
        putNotice("paused", "Paused", "OK", () => { });
        userDismiss(); // A goes, ours shows
        expect(current()).toBe("Paused");
        userDismiss(); // ours closed with its X
        other("B");
        takeNotice("paused");
        await flush();
        expect(current()).toBe("B");
        expect(screen()).toBe("B");
    });

    it("keeps the queue's order when ours leaves from the middle", () => {
        other("A");
        putNotice("activation", "Activate", "Activate", () => { });
        other("B");
        putNotice("plan", "Last day", "Subscribe", () => { });
        takeNotice("activation");
        expect(current()).toBe("A");
        expect(queued()).toEqual(["B", "Last day"]);
        userDismiss();
        expect(current()).toBe("B");
        expect(screen()).toBe("B");
        userDismiss();
        expect(current()).toBe("Last day");
        expect(screen()).toBe("Last day");
    });

    it("a notice put up while another shows waits its turn, and is present meanwhile", () => {
        other("A");
        putNotice("review", "Enjoying Subline?", "Rate", () => { });
        expect(current()).toBe("A");
        expect(noticePresent("review")).toBe(true);
        expect(noticeShowing("review")).toBe("Enjoying Subline?");
        userDismiss();
        expect(current()).toBe("Enjoying Subline?");
        expect(screen()).toBe("Enjoying Subline?");
    });

    it("ours on screen, taken down: the next one shows, and with none the bar is empty", () => {
        putNotice("checking", "Checking your plan", "OK", () => { });
        other("A");
        takeNotice("checking");
        expect(current()).toBe("A");
        expect(screen()).toBe("A");
        putNotice("paused", "Paused", "OK", () => { });
        userDismiss();
        expect(current()).toBe("Paused");
        takeNotice("paused");
        expect(Notices.currentNotice).toBeUndefined();
        expect(Notices.onScreen).toBeNull();
    });

    it("new text in the same slot replaces ours in place (taken down, then put up)", async () => {
        putNotice("activation", "Activate Subline", "Activate", () => { });
        putNotice("activation", "This code is on 3 computers", "Reset", () => { });
        await flush();
        expect(current()).toBe("This code is on 3 computers");
        expect(screen()).toBe("This code is on 3 computers");
        expect(queued()).toEqual([]);
        // Its X still works: it is Vencord's current notice, not a stray one on screen.
        userDismiss();
        expect(Notices.currentNotice).toBeUndefined();
        expect(Notices.onScreen).toBeNull();
    });

    it("the same text twice is shown once; closed by hand, it comes back only when forced", () => {
        putNotice("activation", "Activate Subline", "Activate", () => { });
        putNotice("activation", "Activate Subline", "Activate", () => { });
        expect(queued()).toEqual([]);
        expect(current()).toBe("Activate Subline");
        userDismiss();
        expect(noticePresent("activation")).toBe(false);
        putNotice("activation", "Activate Subline", "Activate", () => { });
        expect(Notices.currentNotice).toBeUndefined();
        putNotice("activation", "Activate Subline", "Activate", () => { }, true);
        expect(current()).toBe("Activate Subline");
    });

    it("a Discord notice showing in Vencord's place is never dismissed; Vencord's queue still moves", async () => {
        putNotice("checking", "Checking your plan", "OK", () => { });
        other("A");
        Notices.discordShows({ id: "discord-1", type: "STREAMER_MODE" });
        takeNotice("checking");
        await flush();
        // Vencord shows the next one in the bar (as upstream does); Discord's was not dismissed by id.
        expect(current()).toBe("A");
        expect(screen()).toBe("A");

        __resetNotices();
        forgetNotices();
        putNotice("checking", "Checking your plan", "OK", () => { });
        Notices.discordShows({ id: "discord-1", type: "STREAMER_MODE" });
        takeNotice("checking");
        await flush();
        expect(Notices.currentNotice).toBeUndefined();
        expect(Notices.onScreen).toEqual({ id: "discord-1", type: "STREAMER_MODE" });
    });

    it("uses Vencord's one-object notice: message, button text and its own callback", () => {
        const clicks: string[] = [];
        putNotice("plan", "Last day", "Subscribe", () => clicks.push("plan"));
        const n = Notices.currentNotice!;
        expect(Array.isArray(n)).toBe(false);
        expect(n).toMatchObject({ type: VENCORD_NOTICE_TYPE, message: "Last day", buttonText: "Subscribe" });
        n.callback({ type: "click" });
        expect(clicks).toEqual(["plan"]);
        expect(Notices.legacyShows()).toBe(0);
    });
});

describe("a loose notice (update, purchase, add-on reload)", () => {
    it("its takeDown takes exactly that notice down, on screen or queued, never another", () => {
        let takeOff = (): void => { throw new Error("not pressed"); };
        other("A");
        showLooseNotice("You're on.", "OK", takeDown => { takeOff = takeDown; });
        other("B");
        expect(queued()).toEqual(["You're on.", "B"]);
        noticesQueue[0]!.callback();
        takeOff();
        expect(current()).toBe("A");
        expect(queued()).toEqual(["B"]);

        __resetNotices();
        let presses = 0;
        showLooseNotice("You're on.", "OK", takeDown => { presses++; takeDown(); });
        other("C");
        const mineNow = Notices.currentNotice!;
        mineNow.callback();
        expect(current()).toBe("C");
        expect(screen()).toBe("C");
        // Its button again (a double click lands after it went): C is not ours, so it stays.
        mineNow.callback();
        expect(presses).toBe(2);
        expect(current()).toBe("C");
        expect(screen()).toBe("C");
    });
});
