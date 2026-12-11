import { describe, expect, it, vi } from "vitest";

import { shareCard } from "../shareCard";
import { copyPng, drawShareCard, fontOf, type PngSource, savePng, SHARE_FILE_NAME, SHARE_SCALE, SHARE_WIDTH, themeOf } from "../shareRender";

/**
 * Drawing, copying and saving the share image, with a fake canvas and a
 * fake clipboard: what is drawn, that no image is ever drawn, and that every
 * failure ends in false with its cause logged, never a throw.
 */

const CARD = shareCard({
    original: "مرحبا <@123456789012345678> كيف حالك",
    translation: "Hello @deniz, how are you?",
    sourceLang: "ar",
    targetLang: "en",
    resolvers: { user: () => "deniz", role: () => undefined, channel: () => undefined },
    names: ["author"]
})!;

function fakeDoc(opts: { noContext?: boolean; light?: boolean; } = {}) {
    const calls: { op: string; args: unknown[]; direction?: string; align?: string; }[] = [];
    const ctx: any = {
        font: "", fillStyle: "", direction: "ltr", textAlign: "left", textBaseline: "",
        measureText: (s: string) => ({ width: Array.from(s).length * 8 }),
        scale: (...a: unknown[]) => calls.push({ op: "scale", args: a }),
        fillRect: (...a: unknown[]) => calls.push({ op: "fillRect", args: a }),
        beginPath: () => { }, arc: () => { }, fill: () => calls.push({ op: "fill", args: [] }),
        fillText: (...a: unknown[]) => calls.push({ op: "fillText", args: a, direction: ctx.direction, align: ctx.textAlign }),
        drawImage: (...a: unknown[]) => calls.push({ op: "drawImage", args: a })
    };
    const canvas: any = { width: 0, height: 0, getContext: () => opts.noContext ? null : ctx };
    const doc: any = {
        documentElement: { classList: { contains: (c: string) => opts.light === true && c === "theme-light" } },
        createElement: vi.fn((tag: string) => tag === "canvas" ? canvas : { click: vi.fn(), remove: vi.fn(), style: {} }),
        body: { appendChild: vi.fn() },
        defaultView: { getComputedStyle: () => ({ fontFamily: "\"gg sans\"" }) }
    };
    return { doc, canvas, ctx, calls };
}

describe("drawShareCard", () => {
    it("draws the card at 2x: Someone, both texts, the languages and the footer; never an image", () => {
        const { doc, canvas, calls } = fakeDoc();
        expect(drawShareCard(CARD, doc)).toBe(canvas);
        expect(canvas.width).toBe(SHARE_WIDTH * SHARE_SCALE);
        expect(canvas.height).toBeGreaterThan(0);
        const texts = calls.filter(c => c.op === "fillText").map(c => c.args[0]);
        expect(texts).toContain("Someone");
        expect(texts).toContain("Arabic → English");
        expect(texts).toContain("✦ Translated by Subline · subline.page");
        expect(texts.join(" ")).toContain("Hello @someone, how are you?");
        expect(texts.join(" ")).not.toMatch(/deniz|author|\d{17}/);
        expect(calls.some(c => c.op === "drawImage")).toBe(false);
    });

    it("draws a right-to-left text right-aligned, and a left-to-right one left-aligned", () => {
        const { doc, calls } = fakeDoc();
        drawShareCard(CARD, doc);
        const arabic = calls.find(c => c.op === "fillText" && /مرحبا/.test(String(c.args[0])))!;
        expect(arabic.direction).toBe("rtl");
        expect(arabic.align).toBe("right");
        expect(arabic.args[1]).toBe(SHARE_WIDTH - 28);
        const english = calls.find(c => c.op === "fillText" && /Hello/.test(String(c.args[0])))!;
        expect(english.direction).toBe("ltr");
        expect(english.align).toBe("left");
    });

    it("a 4,000-character message stays a bounded image (the line cap holds)", () => {
        const long = shareCard({ original: "palabra ".repeat(500), translation: "word ".repeat(800), targetLang: "en", resolvers: { user: () => undefined, role: () => undefined, channel: () => undefined }, names: [] })!;
        const { doc, canvas } = fakeDoc();
        drawShareCard(long, doc);
        // 12 lines a block at most: well under 1,000 CSS px.
        expect(canvas.height / SHARE_SCALE).toBeLessThan(800);
    });

    it("no canvas, no 2D context, or a throw: null, never a crash", () => {
        expect(drawShareCard(CARD, fakeDoc({ noContext: true }).doc)).toBeNull();
        expect(drawShareCard(CARD, undefined)).toBeNull();
        expect(drawShareCard(CARD, { createElement: () => { throw new Error("no DOM"); } })).toBeNull();
    });

    it("follows Discord's theme, dark unless Discord says light; Discord's font first", () => {
        expect(themeOf(fakeDoc({ light: true }).doc)).toBe("light");
        expect(themeOf(fakeDoc().doc)).toBe("dark");
        expect(themeOf(undefined)).toBe("dark");
        expect(themeOf({ documentElement: { classList: { contains: () => { throw new Error("x"); } } } })).toBe("dark");
        expect(fontOf(fakeDoc().doc)).toBe("\"gg sans\", system-ui, sans-serif");
        expect(fontOf(undefined)).toContain("system-ui");
    });
});

const PNG_URL = "data:image/png;base64,iVBORw0KGgo=";
const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
const png = (over: Partial<PngSource> = {}): PngSource => ({ dataUrl: () => PNG_URL, blob: async () => blob, ...over });

class FakeItem {
    constructor(public items: Record<string, Promise<Blob> | Blob>) { }
}

describe("copyPng", () => {
    it("desktop: the data URL goes to the main process; true when it took it", async () => {
        const copyDesktop = vi.fn().mockResolvedValue(true);
        const log = vi.fn();
        expect(await copyPng(png(), { desktop: true, copyDesktop, log })).toBe(true);
        expect(copyDesktop).toHaveBeenCalledWith(PNG_URL);
        expect(log).not.toHaveBeenCalled();
    });

    it("desktop: a refusal, an older main process (a throw), or no PNG is false with the cause logged", async () => {
        const log = vi.fn();
        expect(await copyPng(png(), { desktop: true, copyDesktop: vi.fn().mockResolvedValue(false), log })).toBe(false);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining("did not take"));
        expect(await copyPng(png(), { desktop: true, copyDesktop: vi.fn().mockRejectedValue(new TypeError("helpers.copyImagePng is not a function")), log })).toBe(false);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining("TypeError: helpers.copyImagePng is not a function"));
        const copyDesktop = vi.fn();
        expect(await copyPng(png({ dataUrl: () => null }), { desktop: true, copyDesktop, log })).toBe(false);
        expect(copyDesktop).not.toHaveBeenCalled();
    });

    it("browser: a ClipboardItem holding a PROMISE of the PNG, written once", async () => {
        const write = vi.fn().mockResolvedValue(undefined);
        const log = vi.fn();
        expect(await copyPng(png(), { desktop: false, copyDesktop: vi.fn(), clipboard: { write }, ClipboardItem: FakeItem as any, log })).toBe(true);
        expect(write).toHaveBeenCalledTimes(1);
        const item = write.mock.calls[0]![0][0] as FakeItem;
        expect(item.items["image/png"]).toBeInstanceOf(Promise);
        expect(await item.items["image/png"]).toBe(blob);
    });

    it("browser: permission denied, no clipboard, no ClipboardItem: false with the cause", async () => {
        const log = vi.fn();
        const denied = Object.assign(new Error("Write permission denied."), { name: "NotAllowedError" });
        expect(await copyPng(png(), { desktop: false, copyDesktop: vi.fn(), clipboard: { write: vi.fn().mockRejectedValue(denied) }, ClipboardItem: FakeItem as any, log })).toBe(false);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining("NotAllowedError: Write permission denied."));
        expect(await copyPng(png(), { desktop: false, copyDesktop: vi.fn(), clipboard: null, ClipboardItem: FakeItem as any, log })).toBe(false);
        expect(await copyPng(png(), { desktop: false, copyDesktop: vi.fn(), clipboard: { write: vi.fn() }, ClipboardItem: null, log })).toBe(false);
        expect(log).toHaveBeenLastCalledWith("this browser has no image clipboard");
    });

    it("browser: the canvas gives no PNG: the write fails, false, logged", async () => {
        const log = vi.fn();
        const write = vi.fn(async (items: FakeItem[]) => { await items[0]!.items["image/png"]; });
        expect(await copyPng(png({ blob: async () => null }), { desktop: false, copyDesktop: vi.fn(), clipboard: { write }, ClipboardItem: FakeItem as any, log })).toBe(false);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining("no PNG from the canvas"));
    });
});

describe("savePng", () => {
    it("starts a download named subline-translation.png from a blob URL", async () => {
        const { doc } = fakeDoc();
        const createObjectURL = vi.fn(() => "blob:x");
        doc.defaultView.URL = { createObjectURL, revokeObjectURL: vi.fn() };
        const log = vi.fn();
        vi.useFakeTimers();
        try {
            expect(await savePng(png(), doc, log)).toBe(true);
        } finally {
            vi.useRealTimers();
        }
        const a = doc.createElement.mock.results.find((r: any) => r.value?.click)!.value;
        expect(a.download).toBe(SHARE_FILE_NAME);
        expect(a.href).toBe("blob:x");
        expect(a.click).toHaveBeenCalledTimes(1);
        expect(log).not.toHaveBeenCalled();
    });

    it("no blob: the data URL instead; nothing at all: false, logged; a throw: false, logged", async () => {
        const log = vi.fn();
        const { doc } = fakeDoc();
        doc.defaultView.URL = undefined;
        expect(await savePng(png({ blob: async () => null }), doc, log)).toBe(true);
        expect(await savePng(png({ blob: async () => null, dataUrl: () => null }), doc, log)).toBe(false);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining("could not be made"));
        expect(await savePng(png(), { createElement: () => { throw new Error("no DOM"); }, defaultView: {} }, log)).toBe(false);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining("Error: no DOM"));
    });
});
