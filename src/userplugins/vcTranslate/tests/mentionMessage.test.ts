import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * FIELD REPORT (0.2.0, plan AI, reader en): "@danna balhin ubos" (Cebuano,
 * "move down") showed no translation line. This pins the client's side of the
 * decision for both raw forms Discord can deliver (a real mention, or literal
 * "@danna" text):
 *   - nothing local silences it (shouldSkip / isConfidentlyTargetLanguage);
 *   - ✦ is asked, with the mention rendered as "@name";
 *   - a ✦ translation shows;
 *   - the ONLY way it ends up blank is ✦ answering skip.
 * So any silence is the model's call, not a client rule.
 *
 * 0.2.9: there is no Google tier, so "the mention case" (Google was sent the
 * words without the mentions) is gone: ✦ always reads the whole readable
 * message, mentions included.
 */
const native = vi.hoisted(() => {
    const translateBatch = vi.fn();
    const readStagedBuildId = vi.fn().mockResolvedValue(null);
    const relayStatus = vi.fn().mockResolvedValue({ ok: false, error: "x" });
    (globalThis as any).VencordNative = {
        pluginHelpers: { VcTranslate: { translateBatch, readStagedBuildId, relayStatus, relayCheckout: vi.fn(), relayRedeem: vi.fn() } },
        native: { openExternal: vi.fn() }
    };
    return { translateBatch, readStagedBuildId, relayStatus };
});

import plugin from "../index";
import { __resetEntitlement } from "../entitlement";
import settings from "../settings";
import { shouldSkip } from "../skip";
import { isConfidentlyTargetLanguage } from "../detectLang";
import { clearStore, getTranslation, makeKey } from "../store";
import { __resetTaste } from "../taste";
import { __resetSettings } from "./stubs/api-settings";
import { __resetNotices } from "./stubs/api-notices";
import * as DataStore from "./stubs/api-datastore";
import { __reset as resetPopover } from "./stubs/api-messagepopover";
import { __resetWebpackCommon, __stubSetSelectedChannel, __stubSetUser, FluxDispatcher } from "./stubs/webpack-common";

const HOUR = 3_600_000;
const FORMS = [["a real mention", "<@1234567> balhin ubos"], ["literal @name text", "@danna balhin ubos"]] as const;

async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); }

/** ✦ answers every message it is sent: a translation, or a skip. */
function answer(relay: "translate" | "skip", text = "@danna move down") {
    native.translateBatch.mockImplementation(async (_engine: string, _k: string, payload: string) => {
        const p = JSON.parse(payload);
        return {
            ok: true,
            results: p.messages.map((m: any) => relay === "skip" ? { id: m.id, skip: true } : { id: m.id, lang: "ceb", text, skip: false })
        };
    });
}

/** What ✦ was sent, message texts in order. */
const relayTexts = () => native.translateBatch.mock.calls.filter(c => c[0] === "relay").flatMap(c => JSON.parse(c[2]).messages.map((m: any) => m.text));

async function startAi() {
    DataStore.setEntitlementForTest({ automatic: true, ai: true, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, checkedAt: Date.now() });
    native.relayStatus.mockResolvedValue({ ok: true, plan: "", used: 0, cap: 0, automatic: true, ai: true, tokenExpiresAt: Date.now() + 7 * 24 * HOUR, token: "t.s" });
    settings.store.sublineCode = "slp_ai";
    settings.store.engine = "relay";
    await plugin.start!();
    await flush();
}

async function dispatch(id: string, content: string, extra: Record<string, unknown> = {}) {
    FluxDispatcher.dispatch("MESSAGE_CREATE", { message: { id, channel_id: "c1", content, author: { id: "u2", username: "bob" }, ...extra } });
    await vi.advanceTimersByTimeAsync(30_000);
    await flush();
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(Date.UTC(2026, 8, 25, 12)));
    for (const f of Object.values(native)) f.mockReset();
    native.readStagedBuildId.mockResolvedValue(null);
    clearStore(); __resetTaste(); __resetEntitlement(); __resetSettings(); __resetWebpackCommon(); __resetNotices(); resetPopover(); DataStore.__reset();
    settings.store.globalAuto = true;
    settings.store.targetLang = "en";
    __stubSetSelectedChannel("c1");
});
afterEach(() => { plugin.stop!(); clearStore(); vi.useRealTimers(); });

describe("a short foreign message that starts with a mention", () => {
    for (const [label, content] of FORMS) {
        it(`${label}: no local rule silences it`, () => {
            expect(shouldSkip(content, false, "en")).toBe(false);
            expect(isConfidentlyTargetLanguage(content, "en")).toBe(false);
        });

        it(`${label}: ✦ is asked, with the mention as @name, and its line is stored`, async () => {
            answer("translate");
            await startAi();
            await dispatch("9", content);
            expect(native.translateBatch.mock.calls.every(c => c[0] === "relay")).toBe(true);
            expect(relayTexts()).toHaveLength(1);
            expect(relayTexts()[0]).toMatch(/^@\S+ balhin ubos$/);
            expect(getTranslation(makeKey("9", "en"))).toMatchObject({ via: "relay", text: "@danna move down" });
        });

        it(`${label}: only a ✦ skip leaves it blank`, async () => {
            answer("skip");
            await startAi();
            await dispatch("9", content);
            expect(getTranslation(makeKey("9", "en"))).toMatchObject({ skipped: true, via: "relay" });
        });
    }
});

describe("mentions: ✦ reads the whole readable message (0.2.9)", () => {
    beforeEach(() => {
        __stubSetUser("1234567", { username: "danna", globalName: "Danna Schmidt" });
    });

    it("a leading mention goes with the words, as the name Discord shows", async () => {
        answer("translate", "@Danna Schmidt move down");
        await startAi();
        await dispatch("9", "<@1234567> balhin ubos");
        expect(relayTexts()).toEqual(["@Danna Schmidt balhin ubos"]);
        expect(getTranslation(makeKey("9", "en"))).toMatchObject({ via: "relay", text: "@Danna Schmidt move down" });
    });

    it("mentions at both ends, several of them, roles and everyone: all sent as they read", async () => {
        __stubSetUser("42", { username: "ann" });
        answer("translate", "@everyone @Danna Schmidt, come, everyone @ann");
        await startAi();
        await dispatch("9", "@everyone <@1234567>, kommt alle <@42>");
        expect(relayTexts()).toEqual(["@everyone @Danna Schmidt, kommt alle @ann"]);
        expect(getTranslation(makeKey("9", "en"))).toMatchObject({ text: "@everyone @Danna Schmidt, come, everyone @ann" });
    });

    it("a short reply after a mention keeps its parent: the model reads it against the message it answers", async () => {
        answer("translate", "yes");
        await startAi();
        await dispatch("p1", "sind die gruppenräume klimatisiert an der uni?");
        await dispatch("r1", "<@1234567> ja", { message_reference: { message_id: "p1", channel_id: "c1" }, type: 19 });
        const reply = native.translateBatch.mock.calls.flatMap(c => JSON.parse(c[2]).messages).find((m: any) => m.id === "r1");
        expect(reply).toMatchObject({ text: "@Danna Schmidt ja", replyToId: "p1" });
    });

    it("typed \"@name\" text is not a mention: sent as written", async () => {
        answer("translate");
        await startAi();
        await dispatch("9", "@danna balhin ubos");
        expect(relayTexts()).toEqual(["@danna balhin ubos"]);
    });

    it("a bare mention is still nothing to translate: no request at all", async () => {
        answer("translate");
        await startAi();
        await dispatch("9", "<@1234567>");
        expect(native.translateBatch).not.toHaveBeenCalled();
    });

    it("words plainly in the reader's language: no request at all (the local rule never counted the mention either)", async () => {
        answer("translate");
        await startAi();
        await dispatch("9", "<@1234567> see you tomorrow at the station then");
        expect(native.translateBatch).not.toHaveBeenCalled();
    });

    it("an edit that drops the mention sends the new text whole, and its answer replaces the old line", async () => {
        native.translateBatch.mockImplementation(async (_e: string, _k: string, payload: string) => ({
            ok: true,
            results: JSON.parse(payload).messages.map((m: any) => ({ id: m.id, lang: "ceb", text: m.text.includes("dayon") ? "just move down now" : "@Danna Schmidt move down", skip: false }))
        }));
        await startAi();
        await dispatch("9", "<@1234567> balhin ubos");
        FluxDispatcher.dispatch("MESSAGE_UPDATE", { message: { id: "9", channel_id: "c1", content: "balhin ubos ra dayon", author: { id: "u2", username: "bob" } } });
        await vi.advanceTimersByTimeAsync(30_000);
        await flush();
        expect(relayTexts()).toEqual(["@Danna Schmidt balhin ubos", "balhin ubos ra dayon"]);
        expect(getTranslation(makeKey("9", "en"))).toMatchObject({ text: "just move down now" });
    });

    it("a message in a code with a mention is sent decoded", async () => {
        answer("translate", "hallo welt");
        settings.store.targetLang = "de";
        await startAi();
        await dispatch("9", "<@1234567> 01101000 01100101 01101100 01101100 01101111 00100000 01110111 01101111 01110010 01101100 01100100");
        expect(relayTexts()).toHaveLength(1);
        expect(relayTexts()[0]).toContain("hello world");
        expect(relayTexts()[0]).not.toMatch(/[01]{8}/);
        expect(getTranslation(makeKey("9", "de"))).toMatchObject({ text: "hallo welt" });
    });
});
