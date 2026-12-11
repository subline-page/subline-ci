import { describe, expect, it, vi } from "vitest";

import { type ElectronImageApi, MAX_PNG_DATA_URL_CHARS, PNG_DATA_URL_PREFIX, writePngToClipboard } from "../imageClip";
import * as nativeModule from "../native";

/**
 * The desktop clipboard write for the share image, worst case first: the
 * input is anything a renderer could send over IPC.
 */

const PNG = `${PNG_DATA_URL_PREFIX}iVBORw0KGgo=`;

function fakeElectron(opts: { empty?: boolean; writeThrows?: boolean; createThrows?: boolean; } = {}) {
    const image = { isEmpty: () => opts.empty === true };
    const api = {
        clipboard: { writeImage: vi.fn(() => { if (opts.writeThrows) throw new Error("clipboard busy"); }) },
        nativeImage: { createFromDataURL: vi.fn(() => { if (opts.createThrows) throw new TypeError("bad image"); return image; }) }
    };
    return { api: api as ElectronImageApi & typeof api, image };
}

describe("writePngToClipboard", () => {
    it("refuses anything that is not a PNG data URL, before Electron is touched", () => {
        const { api } = fakeElectron();
        for (const bad of [undefined, null, 7, {}, "", "hello", "data:image/jpeg;base64,AAAA", "data:text/html;base64,PGI+", "file:///etc/passwd",
            `${PNG_DATA_URL_PREFIX}`, `${PNG_DATA_URL_PREFIX}not base64!`, `${PNG_DATA_URL_PREFIX}AAA`, `${PNG_DATA_URL_PREFIX}AA==AA==`]) {
            expect(writePngToClipboard(bad, api), String(bad)).toBe("not a png data url");
        }
        expect(api.nativeImage.createFromDataURL).not.toHaveBeenCalled();
        expect(api.clipboard.writeImage).not.toHaveBeenCalled();
    });

    it("refuses an oversize input without scanning it", () => {
        const { api } = fakeElectron();
        const huge = PNG_DATA_URL_PREFIX + "A".repeat(MAX_PNG_DATA_URL_CHARS);
        expect(writePngToClipboard(huge, api)).toBe("too large");
        expect(api.nativeImage.createFromDataURL).not.toHaveBeenCalled();
    });

    it("writes a good PNG once", () => {
        const { api, image } = fakeElectron();
        expect(writePngToClipboard(PNG, api)).toBeNull();
        expect(api.nativeImage.createFromDataURL).toHaveBeenCalledWith(PNG);
        expect(api.clipboard.writeImage).toHaveBeenCalledTimes(1);
        expect(api.clipboard.writeImage).toHaveBeenCalledWith(image);
    });

    it("names every failure and never throws: no Electron, an empty image, a throw", () => {
        expect(writePngToClipboard(PNG, null)).toBe("no electron");
        expect(writePngToClipboard(PNG, fakeElectron({ empty: true }).api)).toBe("empty image");
        expect(writePngToClipboard(PNG, fakeElectron({ writeThrows: true }).api)).toBe("failed: Error: clipboard busy");
        expect(writePngToClipboard(PNG, fakeElectron({ createThrows: true }).api)).toBe("failed: TypeError: bad image");
    });
});

describe("native.ts copyImagePng", () => {
    it("is a function export (every export becomes an IPC handler) and answers false, never a throw, outside Electron", async () => {
        expect(typeof nativeModule.copyImagePng).toBe("function");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
        try {
            expect(await nativeModule.copyImagePng({} as never, "nonsense")).toBe(false);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining("the share image was not copied: not a png data url"));
        } finally {
            warn.mockRestore();
        }
    });

    it("every export of native.ts is still a function (Vencord hands each to ipcMain.handle)", () => {
        for (const [name, value] of Object.entries(nativeModule)) expect(typeof value, name).toBe("function");
    });
});
