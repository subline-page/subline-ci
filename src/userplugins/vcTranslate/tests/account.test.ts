import { beforeEach, describe, expect, it, vi } from "vitest";

import {
    ACCOUNTS_KEY, accountKeyFor, bindLegacyInstall, type Binding, type CodeFields, type CodeFieldStore, codeSlotFor, connectBindingSetting, dropPendingBind, forgetSessionBinding,
    EMPTY_CODE_FIELDS, installForAccount, NOBODY, notePendingBind, noteLocalAccount, parsePendingBind, type PendingBind, planElsewhere, settleLegacyLink,
    swapCodeFields, SWITCHING
} from "../account";
import {
    __resetTaste, connectInstallIdSetting, EARLY_CHECK_KEY, earlyCheckSince, forgetInstallId, INSTALL_ID_KEY, installIdOnce, knownInstallId,
    loadLocalTasteCount, LOCAL_TASTE_KEY, noteTasteSpent, PRIOR_USE_KEY, priorUseHint, requireAccount, setTasteScope, tasteUsed, useInstallId
} from "../taste";
import * as DataStore from "./stubs/api-datastore";

const A = accountKeyFor("111111111111111111");
const B = accountKeyFor("222222222222222222");
const C = accountKeyFor("333333333333333333");
const OLD = "b".repeat(32);

/** The installer's id and the binding, as Vencord's settings.json holds them. */
let installIdSetting: unknown;
let bindingSetting: unknown;
let pendingSetting: unknown;

beforeEach(() => {
    DataStore.__reset();
    __resetTaste();
    installIdSetting = OLD;
    bindingSetting = "";
    connectInstallIdSetting({ read: () => installIdSetting, write: id => { installIdSetting = id; } });
    pendingSetting = "";
    connectBindingSetting({
        read: () => bindingSetting, write: (b: Binding) => { bindingSetting = b; },
        readPending: () => pendingSetting, writePending: (p: PendingBind | null) => { pendingSetting = p ?? ""; }
    });
    forgetSessionBinding();
});

/** Make DataStore reads of the book fail (IndexedDB gone), and nothing else. */
function unreadableBook() {
    const real = DataStore.get;
    return vi.spyOn(DataStore, "get").mockImplementation(async (key: string) => {
        if (key === ACCOUNTS_KEY) throw new Error("IndexedDB is gone");
        return real(key);
    });
}

describe("the local account key", () => {
    it("is a short local hash, never the Discord id, and the same id always gives the same key", () => {
        expect(A).toMatch(/^a[0-9a-f]{16}$/);
        expect(A).not.toContain("111111111111111111");
        expect(accountKeyFor("111111111111111111")).toBe(A);
        expect(A).not.toBe(B);
    });
});

describe("until a confirmed link, every account uses the install id from before (no takeover)", () => {
    it("the first account and every other one get the installer's id; nothing is bound by signing in", async () => {
        expect(await installForAccount(A)).toEqual({ installId: OLD, legacy: true, accounts: {} });
        expect(await installForAccount(B)).toEqual({ installId: OLD, legacy: true, accounts: {} });
        expect(await installForAccount(A)).toMatchObject({ installId: OLD, legacy: true });
        expect(bindingSetting).toBe("");
        expect((await DataStore.get<any>(ACCOUNTS_KEY))?.bound ?? null).toBeNull();
    });

    it("without an installer id, the id older builds kept is the one everyone shares", async () => {
        installIdSetting = "";
        await DataStore.set(INSTALL_ID_KEY, "c".repeat(32));
        expect((await installForAccount(B)).installId).toBe("c".repeat(32));
        expect((await installForAccount(A)).installId).toBe("c".repeat(32));
    });
});

describe("a confirmed link binds the install id from before to that account", () => {
    it("the linked account keeps it; every other account gets a fresh id of its own, kept", async () => {
        await installForAccount(B);
        expect(await bindLegacyInstall(A, OLD)).toBe(true);
        expect(bindingSetting).toEqual({ account: A, id: OLD });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).bound).toEqual({ account: A, id: OLD });
        expect(await installForAccount(A)).toMatchObject({ installId: OLD, legacy: true });
        const b = await installForAccount(B);
        expect(b.legacy).toBe(false);
        expect(b.installId).toMatch(/^[0-9a-f]{32}$/);
        expect(b.installId).not.toBe(OLD);
        expect((await installForAccount(B)).installId).toBe(b.installId);
        const c = await installForAccount(C);
        expect(c.installId).not.toBe(OLD);
        expect(c.installId).not.toBe(b.installId);
        // The Discord id itself is stored nowhere.
        expect(JSON.stringify(await DataStore.get(ACCOUNTS_KEY))).not.toContain("111111111111111111");
        expect(JSON.stringify(bindingSetting)).not.toContain("111111111111111111");
    });

    it("a binding is never moved to another account by a later link", async () => {
        await bindLegacyInstall(A, OLD);
        expect(await bindLegacyInstall(B, OLD)).toBe(false);
        expect(bindingSetting).toEqual({ account: A, id: OLD });
        expect(await installForAccount(A)).toMatchObject({ installId: OLD, legacy: true });
        expect((await installForAccount(B)).legacy).toBe(false);
    });

    it("binding again for the same account is fine (a second link on that computer)", async () => {
        await bindLegacyInstall(A, OLD);
        expect(await bindLegacyInstall(A, OLD)).toBe(true);
    });

    it("refuses a malformed account or id, and writes nothing", async () => {
        expect(await bindLegacyInstall("nope", OLD)).toBe(false);
        expect(await bindLegacyInstall(A, "free_x")).toBe(false);
        expect(bindingSetting).toBe("");
        expect(await DataStore.get(ACCOUNTS_KEY)).toBeUndefined();
    });

    it("an id an older build kept for the bound account is never handed to it, nor to anyone", async () => {
        await DataStore.set(ACCOUNTS_KEY, { ids: { [A]: "e".repeat(32), [B]: OLD } });
        await bindLegacyInstall(A, OLD);
        expect((await installForAccount(A)).installId).toBe(OLD);
        // B's stored entry was the id from before: never used, a fresh one instead.
        const b = await installForAccount(B);
        expect(b.installId).not.toBe(OLD);
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).ids[A]).toBeUndefined();
    });

    it("an emptied book (Discord's data cleared) keeps the binding from the settings, and writes it back", async () => {
        await bindLegacyInstall(A, OLD);
        DataStore.__reset();
        const b = await installForAccount(B);
        expect(b.installId).not.toBe(OLD);
        expect(await installForAccount(A)).toMatchObject({ installId: OLD, legacy: true });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).bound).toEqual({ account: A, id: OLD });
    });

    it("settings that lost the binding (settings.json replaced) get it back from the book", async () => {
        await bindLegacyInstall(A, OLD);
        bindingSetting = "";
        expect((await installForAccount(B)).legacy).toBe(false);
        expect(bindingSetting).toEqual({ account: A, id: OLD });
    });

    it("a reinstall seeds a new id nobody linked: everyone shares it again", async () => {
        await bindLegacyInstall(A, OLD);
        installIdSetting = "d".repeat(32);
        expect(await installForAccount(B)).toMatchObject({ installId: "d".repeat(32), legacy: true });
        expect(await installForAccount(A)).toMatchObject({ installId: "d".repeat(32), legacy: true });
        // ...and a confirmed link binds the new one.
        expect(await bindLegacyInstall(B, "d".repeat(32))).toBe(true);
        expect((await installForAccount(A)).legacy).toBe(false);
    });

    it("a malformed binding in the settings or the book is no binding", async () => {
        bindingSetting = { account: "not-a-key", id: OLD };
        await DataStore.set(ACCOUNTS_KEY, { bound: { account: A, id: "short" } });
        expect(await installForAccount(B)).toMatchObject({ installId: OLD, legacy: true });
    });
});

describe("a link whose answer never came (rule 3: the pending bind)", () => {
    it("the sender is written to both stores; a second account is added, never replaces it", async () => {
        expect(await notePendingBind(A, OLD)).toBe(true);
        expect(pendingSetting).toEqual({ id: OLD, accounts: [A] });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).pending).toEqual({ id: OLD, accounts: [A] });
        await notePendingBind(A, OLD);
        await notePendingBind(B, OLD);
        expect(pendingSetting).toEqual({ id: OLD, accounts: [A, B] });
        // Nothing binds by being written down.
        expect(bindingSetting).toBe("");
        expect((await installForAccount(B)).installId).toBe(OLD);
    });

    it("settles to the one account that sent a link, binds it, and ends the pending bind", async () => {
        await notePendingBind(A, OLD);
        expect(await settleLegacyLink(OLD)).toBe(A);
        expect(bindingSetting).toEqual({ account: A, id: OLD });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).bound).toEqual({ account: A, id: OLD });
        expect(pendingSetting).toBe("");
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).pending).toBeNull();
        expect((await installForAccount(B)).legacy).toBe(false);
        expect(await installForAccount(A)).toMatchObject({ installId: OLD, legacy: true });
    });

    it("settles to NOBODY with no sender or with two: every account gets its own id, and no later link here takes it", async () => {
        expect(await settleLegacyLink(OLD)).toBe(NOBODY);
        expect(bindingSetting).toEqual({ account: NOBODY, id: OLD });
        expect((await installForAccount(A)).legacy).toBe(false);
        expect((await installForAccount(B)).legacy).toBe(false);
        expect(await bindLegacyInstall(A, OLD)).toBe(false);
        forgetSessionBinding();
        bindingSetting = "";
        DataStore.__reset();
        await notePendingBind(A, OLD);
        await notePendingBind(B, OLD);
        expect(await settleLegacyLink(OLD)).toBe(NOBODY);
    });

    it("a binding already made decides, whatever is pending", async () => {
        await bindLegacyInstall(B, OLD);
        await notePendingBind(A, OLD);
        expect(pendingSetting).toBe("");
        expect(await settleLegacyLink(OLD)).toBe(B);
    });

    it("either copy alone counts, and the two together are one list (a lost entry can only make it NOBODY)", async () => {
        await notePendingBind(A, OLD);
        DataStore.__reset();
        expect(await settleLegacyLink(OLD)).toBe(A);
        forgetSessionBinding();
        bindingSetting = "";
        DataStore.__reset();
        pendingSetting = { id: OLD, accounts: [A] };
        await DataStore.set(ACCOUNTS_KEY, { pending: { id: OLD, accounts: [B] } });
        expect(await settleLegacyLink(OLD)).toBe(NOBODY);
    });

    it("a pending bind for another id (a reinstall) is none", async () => {
        pendingSetting = { id: "d".repeat(32), accounts: [A] };
        expect(await settleLegacyLink(OLD)).toBe(NOBODY);
    });

    it("a refusal that wrote nothing takes only that sender off", async () => {
        await notePendingBind(A, OLD);
        await notePendingBind(B, OLD);
        await dropPendingBind(A, OLD);
        expect(pendingSetting).toEqual({ id: OLD, accounts: [B] });
        await dropPendingBind(B, OLD);
        expect(pendingSetting).toBe("");
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).pending).toBeNull();
    });

    it("malformed pending binds are none; malformed accounts in one are dropped", () => {
        expect(parsePendingBind(null)).toBeNull();
        expect(parsePendingBind({ id: "short", accounts: [A] })).toBeNull();
        expect(parsePendingBind({ id: OLD, accounts: "x" })).toBeNull();
        expect(parsePendingBind({ id: OLD, accounts: ["junk", 5, NOBODY] })).toBeNull();
        expect(parsePendingBind({ id: OLD, accounts: [A, "junk", A, B] })).toEqual({ id: OLD, accounts: [A, B] });
    });

    it("refuses a malformed account or id, and writes nothing", async () => {
        expect(await notePendingBind("nope", OLD)).toBe(false);
        expect(await notePendingBind(A, "free_x")).toBe(false);
        expect(pendingSetting).toBe("");
    });

    it("WORST CASE, neither store can be written: the session still keeps the other account off the id", async () => {
        connectBindingSetting({ read: () => "", write: () => { throw new Error("settings gone"); } });
        const spy = vi.spyOn(DataStore, "set").mockRejectedValue(new Error("quota"));
        expect(await settleLegacyLink(OLD)).toBe(NOBODY);
        expect((await installForAccount(A)).legacy).toBe(false);
        expect(await bindLegacyInstall(A, OLD, { relaySaid: true })).toBe(false);
        expect((await installForAccount(A)).legacy).toBe(true);
        expect((await installForAccount(B)).legacy).toBe(false);
        spy.mockRestore();
    });
});

describe("a binding follows the relay's own answer to this account's link (relaySaid)", () => {
    it("replaces another account's binding only when the relay said so", async () => {
        await bindLegacyInstall(A, OLD);
        expect(await bindLegacyInstall(B, OLD)).toBe(false);
        expect(await bindLegacyInstall(B, OLD, { relaySaid: true })).toBe(true);
        expect(bindingSetting).toEqual({ account: B, id: OLD });
        expect((await installForAccount(A)).legacy).toBe(false);
    });
});

describe("worst case: an unreadable book", () => {
    it("with a binding in the settings: the bound account gets its id; another gets a fresh one, written nowhere", async () => {
        await bindLegacyInstall(A, OLD);
        const spy = unreadableBook();
        const b = await installForAccount(B);
        const a = await installForAccount(A);
        spy.mockRestore();
        expect(b).toMatchObject({ legacy: false, accounts: {} });
        expect(b.installId).not.toBe(OLD);
        expect(a).toMatchObject({ installId: OLD, legacy: true });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).ids[B]).toBeUndefined();
    });

    it("with no binding anywhere: everyone shares the id from before (nothing was bound)", async () => {
        const spy = unreadableBook();
        expect(await installForAccount(B)).toMatchObject({ installId: OLD, legacy: true });
        spy.mockRestore();
    });

    it("a write that fails still gives this session its id, and never throws", async () => {
        await bindLegacyInstall(A, OLD);
        const spy = vi.spyOn(DataStore, "set").mockRejectedValue(new Error("quota"));
        const b = await installForAccount(B);
        spy.mockRestore();
        expect(b.legacy).toBe(false);
        expect(b.installId).not.toBe(OLD);
    });
});

describe("the accounts that linked here (local names for \"your plan is on @main\")", () => {
    it("remembers a name and whether the plan is live, writing only on a change", async () => {
        expect(await noteLocalAccount(A, { name: "main", plan: true })).toEqual({ [A]: { name: "main", plan: true } });
        const writes = DataStore.writes.filter(k => k === ACCOUNTS_KEY).length;
        await noteLocalAccount(A, { name: "main", plan: true });
        expect(DataStore.writes.filter(k => k === ACCOUNTS_KEY).length).toBe(writes);
        await noteLocalAccount(A, { name: "main", plan: false });
        expect((await DataStore.get<any>(ACCOUNTS_KEY)).accounts[A]).toEqual({ name: "main", plan: false });
        expect((await installForAccount(B)).accounts).toEqual({ [A]: { name: "main", plan: false } });
    });

    it("refuses a malformed entry, and an unreadable book is null", async () => {
        expect(await noteLocalAccount("x", { name: "a", plan: true })).toBeNull();
        expect(await noteLocalAccount(A, { name: "", plan: true })).toBeNull();
        expect(await noteLocalAccount(A, { name: "n".repeat(65), plan: true })).toBeNull();
        const spy = unreadableBook();
        expect(await noteLocalAccount(A, { name: "main", plan: true })).toBeNull();
        spy.mockRestore();
    });

    it("drops malformed remembered entries when reading", async () => {
        await DataStore.set(ACCOUNTS_KEY, { accounts: { [A]: { name: "main", plan: true }, [B]: { name: 5 }, junk: { name: "x", plan: true } } });
        expect((await installForAccount(C)).accounts).toEqual({ [A]: { name: "main", plan: true } });
    });

    it("planElsewhere names another account with a live plan, never this one, never one without a plan", () => {
        const accounts = { [A]: { name: "main", plan: true }, [B]: { name: "alt", plan: false } };
        expect(planElsewhere(B, accounts)).toBe("main");
        expect(planElsewhere(A, accounts)).toBeNull();
        expect(planElsewhere(C, { [B]: { name: "alt", plan: false } })).toBeNull();
        expect(planElsewhere(null, {})).toBeNull();
    });
});

describe("installIdOnce waits for the signed-in account", () => {
    it("never answers with an id before the account is known, then answers with that account's", async () => {
        requireAccount(true);
        let got: string | null = null;
        void installIdOnce().then(id => { got = id; });
        for (let i = 0; i < 10; i++) await Promise.resolve();
        expect(got).toBeNull();
        useInstallId("f".repeat(32));
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(got).toBe("f".repeat(32));
        expect(await installIdOnce()).toBe("f".repeat(32));
    });

    it("on a switch, nothing gets the previous account's id", async () => {
        requireAccount(true);
        useInstallId("f".repeat(32));
        forgetInstallId();
        expect(knownInstallId()).toBeNull();
        let got: string | null = null;
        void installIdOnce().then(id => { got = id; });
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(got).toBeNull();
        useInstallId("9".repeat(32));
        for (let i = 0; i < 5; i++) await Promise.resolve();
        expect(got).toBe("9".repeat(32));
    });
});

/** The settings, as a plain object. */
function fieldStore(initial: Partial<{ fields: CodeFields; holder: string; stash: Record<string, CodeFields>; }> = {}) {
    const s = {
        fields: initial.fields ?? { ...EMPTY_CODE_FIELDS },
        holder: initial.holder ?? "",
        stash: initial.stash ?? {} as Record<string, CodeFields>,
        log: [] as string[]
    };
    const store: CodeFieldStore = {
        read: () => s.fields,
        write: f => { s.log.push("fields"); s.fields = f; },
        holder: () => s.holder,
        setHolder: h => { s.log.push(`holder:${h === SWITCHING ? "switching" : h === A ? "A" : h === B ? "B" : h === "" ? "legacy" : h}`); s.holder = h; },
        stash: () => s.stash,
        setStash: st => { s.log.push("stash"); s.stash = st; }
    };
    return { s, store };
}

const codeOld: CodeFields = { code: "slp_OLD", cleared: "slp_gone", deadSeen: { code: "", at: 0 } };

describe("the saved code follows the install id's slot", () => {
    it("the slot is \"\" for the install id from before, the account's own key otherwise", () => {
        expect(codeSlotFor(A, true)).toBe("");
        expect(codeSlotFor(A, false)).toBe(A);
    });

    it("before 0.2.8, and while the id from before is shared, every account keeps the same code: nothing moves", () => {
        const { s, store } = fieldStore({ fields: codeOld });
        expect(swapCodeFields(store, "")).toBe(false);
        expect(swapCodeFields(store, "")).toBe(false);
        expect(s.fields).toEqual(codeOld);
        expect(s.log).toEqual([]);
    });

    it("an account on its own id stashes the shared code and starts empty; back on the shared slot, it comes back", () => {
        const { s, store } = fieldStore({ fields: codeOld });
        expect(swapCodeFields(store, B)).toBe(true);
        expect(s.fields).toEqual(EMPTY_CODE_FIELDS);
        expect(s.holder).toBe(B);
        expect(s.stash[""]).toEqual(codeOld);
        s.fields = { code: "slp_B", cleared: "", deadSeen: { code: "", at: 0 } };
        expect(swapCodeFields(store, "")).toBe(true);
        expect(s.fields).toEqual(codeOld);
        expect(s.stash[B]?.code).toBe("slp_B");
    });

    it("writes in an order an interruption can be recovered from: stash, switching, fields, holder", () => {
        const { s, store } = fieldStore({ fields: codeOld });
        swapCodeFields(store, B);
        expect(s.log).toEqual(["stash", "holder:switching", "fields", "holder:B"]);
    });

    it("an interrupted swap is repaired from the stash on the next start, whichever slot comes in", () => {
        const half = fieldStore({ fields: { code: "slp_half", cleared: "", deadSeen: { code: "", at: 0 } }, holder: SWITCHING, stash: { "": codeOld } });
        swapCodeFields(half.store, "");
        expect(half.s.fields).toEqual(codeOld);
        expect(half.s.holder).toBe("");
        const half2 = fieldStore({ fields: codeOld, holder: SWITCHING, stash: { "": codeOld } });
        swapCodeFields(half2.store, B);
        expect(half2.s.fields).toEqual(EMPTY_CODE_FIELDS);
        expect(half2.s.stash[""]).toEqual(codeOld);
    });

    it("a malformed stash entry comes out empty", () => {
        const { s, store } = fieldStore({ fields: codeOld, stash: { [B]: { code: 5, deadSeen: "x" } as any } });
        swapCodeFields(store, B);
        expect(s.fields).toEqual(EMPTY_CODE_FIELDS);
    });
});

describe("per-install state (previews, the early-user hint)", () => {
    const NOW = Date.UTC(2026, 9, 13, 12);

    it("the install id from before keeps the keys older builds wrote; an account's own id has its own", async () => {
        noteTasteSpent(NOW);
        expect(DataStore.writes).toContain(LOCAL_TASTE_KEY);
        setTasteScope(B);
        expect(tasteUsed(NOW)).toBe(0);
        noteTasteSpent(NOW);
        noteTasteSpent(NOW);
        await Promise.resolve();
        expect(await DataStore.get(`${LOCAL_TASTE_KEY}:${B}`)).toMatchObject({ used: 2 });
        expect(await DataStore.get(LOCAL_TASTE_KEY)).toMatchObject({ used: 1 });
        setTasteScope("");
        await loadLocalTasteCount();
        expect(tasteUsed(NOW)).toBe(1);
    });

    it("the early-user hint and its check belong to the install id from before only", async () => {
        await DataStore.set(PRIOR_USE_KEY, "pending");
        expect(await priorUseHint(0)).toBe(true);
        setTasteScope(B);
        expect(await priorUseHint(0)).toBe(false);
        expect(await priorUseHint(NOW)).toBe(false);
        await earlyCheckSince(NOW);
        await Promise.resolve();
        expect(await DataStore.get(`${EARLY_CHECK_KEY}:${B}`)).toBe(NOW);
        expect(await DataStore.get(EARLY_CHECK_KEY)).toBeUndefined();
    });
});
