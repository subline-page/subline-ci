import { describe, expect, it } from "vitest";

import { getVersionSwitch, RELAY_SWITCH_URL } from "../engines/relay";

/** The version switch (relay versionSwitch.ts): the client asks, the boot guard uses the stored answer next start. */
describe("getVersionSwitch", () => {
    const answering = (status: number, body: unknown) => {
        const urls: string[] = [];
        const f = (async (url: string) => { urls.push(url); return new Response(typeof body === "string" ? body : JSON.stringify(body), { status }); }) as unknown as typeof fetch;
        return { f, urls };
    };

    it("asks with the version only, and reads off true or false", async () => {
        const on = answering(200, { ok: true, off: false });
        expect(await getVersionSwitch("addon/0.2.12", on.f)).toBe(false);
        expect(on.urls).toEqual([`${RELAY_SWITCH_URL}?app=addon%2F0.2.12`]);
        expect(await getVersionSwitch("0.2.12", answering(200, { ok: true, off: true }).f)).toBe(true);
    });

    it("anything else is unknown (null), so the stored answer is kept", async () => {
        for (const [s, b] of [[503, { ok: false }], [200, { ok: true }], [200, { ok: true, off: "yes" }], [200, "not json"], [400, { ok: false }]] as const) {
            expect(await getVersionSwitch("0.2.12", answering(s, b).f)).toBeNull();
        }
        const throwing = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
        expect(await getVersionSwitch("0.2.12", throwing)).toBeNull();
    });

    it("never sends something that is not a version", async () => {
        const a = answering(200, { ok: true, off: true });
        for (const bad of ["", "0.2", "x/0.2.12", "0.2.12&x=1", "../0.2.12"]) expect(await getVersionSwitch(bad, a.f)).toBeNull();
        expect(a.urls).toEqual([]);
    });

    it("gives up after its timeout", async () => {
        const hang = ((_: string, init: RequestInit) => new Promise((_r, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
        expect(await getVersionSwitch("0.2.12", hang, 20)).toBeNull();
    });
});
