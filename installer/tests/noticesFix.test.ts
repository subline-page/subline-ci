/**
 * Vencord's Notices on Discord's real NoticeStore: why the build fixes
 * upstream's dismissNotice and popNotice (vencordRewrites.mjs
 * NOTICES_POP_FIXED), and that the fix works.
 *
 * WHAT RUNS. The pinned upstream src/api/Notices.tsx (Vencord main a846785),
 * as it is and as the build rewrites it, compiled with TypeScript; NoticesAPI's
 * own patches (upstream src/plugins/_api/notices.ts) applied to the verbatim
 * NoticeStore handlers of Discord's bundle (Stable/PTB 677695, Canary 678791,
 * fixtures/noticeStore.discord.json); and a dispatcher that works like
 * Discord's (module 855986 on Stable 677695): every dispatch waits in one
 * queue, one made inside a dispatch runs after it within the same flush, and
 * its promise settles when its handlers have run. Discord's notice bar shows
 * the store's notice (useStateFromStores on getNotice()).
 *
 * Worst case first: the unfixed upstream leaves the last notice on screen
 * after its X, and loses a notice put up right after a popNotice.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { canonicalize } from "../../scripts/checkPatches.mjs";
import { fixUpstreamPatches, NOTICES_POP_ANCHOR, NOTICES_POP_FIXED, UPSTREAM_PATCH_FIXES } from "../scripts/vencordRewrites.mjs";

const ts = createRequire(join(import.meta.dirname, "..", "package.json"))("typescript");
const fixture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");

const NOTICES = fixture("Notices.pinned.tsx.txt");
const NOTICES_API = fixture("noticesApi.pinned.ts.txt");
const STORE = JSON.parse(fixture("noticeStore.discord.json")) as { handlers: string; recomputeHead: string; };

type Action = { type: string;[k: string]: unknown; };
type Handler = (action: Action) => unknown;

/** Discord's Flux dispatcher, as module 855986 dispatches: one wait queue, flushed once. */
function makeDispatcher() {
    const handlers = new Map<string, Handler[]>();
    const waiting: (() => void)[] = [];
    let flushing = false;
    const types: string[] = [];
    const flush = () => {
        if (flushing) return;
        flushing = true;
        try {
            while (waiting.length > 0) waiting.shift()!();
        } finally {
            flushing = false;
        }
    };
    return {
        types,
        register(map: Record<string, Handler>) {
            for (const [type, fn] of Object.entries(map)) handlers.set(type, [...(handlers.get(type) ?? []), fn]);
        },
        dispatch(action: Action): Promise<void> {
            return new Promise((resolve, reject) => {
                waiting.push(() => {
                    try {
                        if (action.type == null || action.type === "") throw new Error("Dispatch.dispatch(...) called without an action type");
                        types.push(action.type);
                        for (const h of handlers.get(action.type) ?? []) h(action);
                        resolve();
                    } catch (e) {
                        reject(e);
                    }
                });
                flush();
            });
        }
    };
}

/** Compile a Vencord TypeScript module and run it with the given imports. */
function load(source: string, fileName: string, imports: Record<string, unknown>): any {
    const { outputText } = ts.transpileModule(source, {
        fileName,
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, jsxFactory: "__h", jsxFragmentFactory: "__f" }
    });
    const module = { exports: {} as any };
    const req = (name: string) => {
        if (!(name in imports)) throw new Error(`${fileName} imports ${name}, which this test does not provide`);
        return imports[name];
    };
    new Function("require", "module", "exports", "__h", "__f", outputText)(req, module, module.exports, () => null, null);
    return module.exports;
}

/** NoticesAPI's NoticeStore patches (the plugin's own replacements) applied to Discord's store code. */
function patchedStore(): string {
    const plugin = load(NOTICES_API, "notices.ts", {
        "@api/Notices": { _renderNotice: () => null, VENCORD_NOTICE_TYPE: "VencordNotice" },
        "@components/ErrorBoundary": { default: { wrap: (f: unknown) => f } },
        "@utils/constants": { Devs: { Ven: {} } },
        "@utils/types": { default: (p: unknown) => p }
    }).default;
    const patch = plugin.patches.find((p: any) => p.find === "\"NoticeStore\"");
    let code = `${STORE.recomputeHead};c$=discord.next}\nconst handlers=({${STORE.handlers}});`;
    for (const r of patch.replacement) {
        const match = canonicalize(r.match, (k: string) => k);
        const before = code;
        code = code.replace(match, r.replace);
        expect(code, `NoticesAPI replacement ${String(r.match)} applies to Discord's NoticeStore`).not.toBe(before);
    }
    return code;
}

function harness({ fixed }: { fixed: boolean; }) {
    const dispatcher = makeDispatcher();
    const source = fixed ? fixUpstreamPatches("src/api/Notices.tsx", NOTICES) : NOTICES;
    const N = load(source, "Notices.tsx", {
        "@components/ErrorBoundary": { default: Object.assign(() => null, { wrap: (f: unknown) => f }) },
        "@utils/misc": { isObject: (o: unknown) => typeof o === "object" && o !== null && !Array.isArray(o) },
        "@utils/react": { isPrimitiveReactNode: (n: unknown) => ["string", "number", "bigint", "boolean", "undefined"].includes(typeof n) },
        "@webpack": { filters: { byCode: () => () => false, byProps: () => () => false }, mapMangledModuleLazy: () => ({ Notice: () => null, NoticeButton: () => null, NoticeCloseButton: () => null, _NoticeColors: {} }) },
        "@webpack/common": { FluxDispatcher: dispatcher }
    });
    const Vencord = { Api: { Notices: N } };
    const store = new Function("Vencord", `
        let c$ = null;
        const discord = { next: null, dismissed: [] };
        const s$ = { A: { isConnected: () => true } }, H = { kqX: { GLOBAL_BANNER_PREVIEW: "GLOBAL_BANNER_PREVIEW" } };
        const dW = { Ay: { getConfig: () => null } }, ek = { default: { getCurrentUser: () => ({ id: "me" }) } };
        const dI = { A: { getPremiumSubscription: () => null } };
        function cz(type) { discord.dismissed.push(type); }
        ${patchedStore()}
        return { handlers, discord, notice: () => c$ };
    `)(Vencord);
    dispatcher.register(store.handlers);
    const show = (message: string) => N.showNotice({ message, buttonText: "OK", callback: () => { } });
    const onScreen = () => store.notice()?.message ?? store.notice();
    const current = () => N.currentNotice?.message;
    const queued = () => N.noticesQueue.map((n: any) => n.message);
    return { N, store, dispatcher, show, onScreen, current, queued };
}

async function settle() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

describe("the build's fix to Vencord's Notices", () => {
    it("is one anchored rewrite of the pinned src/api/Notices.tsx", () => {
        expect(UPSTREAM_PATCH_FIXES.filter(f => f.file === "src/api/Notices.tsx")).toEqual([{ file: "src/api/Notices.tsx", what: "Notices dismissNotice and popNotice", from: NOTICES_POP_ANCHOR, to: NOTICES_POP_FIXED }]);
        expect(NOTICES.split(NOTICES_POP_ANCHOR).length - 1).toBe(1);
        const out = fixUpstreamPatches("src/api/Notices.tsx", NOTICES);
        expect(out).toContain("FluxDispatcher.dispatch({ ...notice, type: \"NOTICE_DISMISS\" })");
        expect(out).not.toContain("{ type: \"NOTICE_DISMISS\", ...notice }");
        // Everything else in the file is upstream's.
        expect(out.replace(NOTICES_POP_FIXED, NOTICES_POP_ANCHOR)).toBe(NOTICES);
    });

    it("a pin that moved the code fails the build instead of shipping without the fix", () => {
        const moved = NOTICES.replace("        currentNotice = undefined;\n        await dismissNotice(notice);", "        await dismissNotice(notice);");
        expect(() => fixUpstreamPatches("src/api/Notices.tsx", moved)).toThrow(/expected exactly one Notices dismissNotice and popNotice, found 0/);
    });
});

describe("unfixed upstream (why the fix exists)", () => {
    it("the X on the only notice leaves it on Discord's bar: the dismiss goes out as type VencordNotice", async () => {
        const h = harness({ fixed: false });
        h.show("Subline updated. Restart Discord.");
        expect(h.onScreen()).toBe("Subline updated. Restart Discord.");
        await h.N.popNotice();
        expect(h.N.currentNotice).toBeUndefined();
        expect(h.dispatcher.types).toContain("VencordNotice");
        expect(h.dispatcher.types).not.toContain("NOTICE_DISMISS");
        expect(h.onScreen()).toBe("Subline updated. Restart Discord.");
    });

    it("a notice put up right after popNotice is on the bar but no longer Vencord's current one", async () => {
        const h = harness({ fixed: false });
        h.show("Activate Subline");
        void h.N.popNotice();
        h.show("This code is on 3 computers");
        await settle();
        expect(h.onScreen()).toBe("This code is on 3 computers");
        expect(h.N.currentNotice).toBeUndefined();
    });
});

describe("fixed: Vencord's notices on Discord's NoticeStore", () => {
    it("the X on the only notice takes it off the bar", async () => {
        const h = harness({ fixed: true });
        h.show("Subline updated. Restart Discord.");
        await h.N.popNotice();
        expect(h.dispatcher.types).toEqual(["NOTICE_SHOW", "NOTICE_DISMISS"]);
        expect(h.store.notice()).toBeNull();
        expect(h.N.currentNotice).toBeUndefined();
        // A Vencord notice is never recorded as a dismissed Discord notice type.
        expect(h.store.discord.dismissed).toEqual([]);
    });

    it("keeps the queue's order: each X shows the next, none is skipped", async () => {
        const h = harness({ fixed: true });
        h.show("A");
        h.show("B");
        h.show("C");
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["A", "A", ["B", "C"]]);
        await h.N.popNotice();
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["B", "B", ["C"]]);
        await h.N.popNotice();
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["C", "C", []]);
        await h.N.popNotice();
        expect([h.store.notice(), h.N.currentNotice, h.queued()]).toEqual([null, undefined, []]);
    });

    it("a notice put up right after popNotice is Vencord's current one, and its X works", async () => {
        const h = harness({ fixed: true });
        h.show("Activate Subline");
        void h.N.popNotice();
        h.show("This code is on 3 computers");
        await settle();
        expect(h.onScreen()).toBe("This code is on 3 computers");
        expect(h.current()).toBe("This code is on 3 computers");
        await h.N.popNotice();
        expect(h.store.notice()).toBeNull();
    });

    it("the same inside a Flux dispatch (the dismiss runs after the handler): nothing is lost", async () => {
        const h = harness({ fixed: true });
        h.show("Activate Subline");
        h.show("Queued before");
        h.dispatcher.register({
            TEST_EVENT: () => {
                void h.N.popNotice();
                h.show("Put up in the handler");
            }
        });
        await h.dispatcher.dispatch({ type: "TEST_EVENT" });
        await settle();
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["Queued before", "Queued before", ["Put up in the handler"]]);
        await h.N.popNotice();
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["Put up in the handler", "Put up in the handler", []]);
    });

    it("a Discord notice on the bar in Vencord's place is not dismissed, and Vencord's queue still moves", async () => {
        const h = harness({ fixed: true });
        h.show("A");
        await h.dispatcher.dispatch({ type: "NOTICE_SHOW", notice: { id: "discord-1", type: "STREAMER_MODE" } });
        await h.N.popNotice();
        expect(h.store.discord.dismissed).toEqual([]);
        expect(h.store.notice()).toEqual({ id: "discord-1", type: "STREAMER_MODE" });
        expect(h.N.currentNotice).toBeUndefined();

        h.show("B");
        h.show("C");
        await h.dispatcher.dispatch({ type: "NOTICE_SHOW", notice: { id: "discord-2", type: "STREAMER_MODE" } });
        await h.N.popNotice();
        expect(h.store.discord.dismissed).toEqual([]);
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["C", "C", []]);
    });

    it("Discord's own dismiss of a Vencord notice (no id) still shows the next one", async () => {
        const h = harness({ fixed: true });
        h.show("A");
        h.show("B");
        await h.dispatcher.dispatch({ type: "NOTICE_DISMISS" });
        expect([h.onScreen(), h.current(), h.queued()]).toEqual(["B", "B", []]);
    });
});
