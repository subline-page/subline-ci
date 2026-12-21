/**
 * The model's reading of a Discord host update (scripts/discordHostCode.mjs)
 * and the local update endpoint of the background cases
 * (scripts/discordUpdateEndpoint.mjs). Owner order 2026-12-21: what a Discord
 * update changed is read by a model with the real code as context, never
 * matched by a regex; a judge that fails never counts as a pass.
 */
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { decideReading, fileChanges, hostBrief, keepKind, PATH_IDS, printableStrings, readAsar, tarReader } from "../../scripts/discordHostCode.mjs";
import { routeRequest, startEndpoint } from "../../scripts/discordUpdateEndpoint.mjs";

/** A tar of [name, data] entries (ustar; long names through a GNU "L" record). */
function tar(entries: Array<[string, Buffer]>): Buffer {
    const header = (name: string, size: number, type: string) => {
        const h = Buffer.alloc(512);
        h.write(name.slice(0, 99), 0);
        h.write("0000644\0", 100);
        h.write(size.toString(8).padStart(11, "0") + "\0", 124);
        h.write(type, 156);
        h.write("ustar\0", 257);
        return h;
    };
    const pad = (b: Buffer) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
    const out: Buffer[] = [];
    for (const [name, data] of entries) {
        if (name.length > 99) out.push(header("././@LongLink", name.length + 1, "L"), pad(Buffer.from(name + "\0")));
        out.push(header(name, data.length, "0"), pad(data));
    }
    out.push(Buffer.alloc(1024));
    return Buffer.concat(out);
}

/** An asar with the given files. */
function asar(files: Record<string, string>): Buffer {
    let offset = 0;
    const tree: any = { files: {} };
    const blobs: Buffer[] = [];
    for (const [path, text] of Object.entries(files)) {
        const parts = path.split("/");
        let node = tree;
        for (const p of parts.slice(0, -1)) node = node.files[p] ??= { files: {} };
        const b = Buffer.from(text);
        node.files[parts.at(-1)!] = { size: b.length, offset: String(offset) };
        offset += b.length;
        blobs.push(b);
    }
    const json = Buffer.from(JSON.stringify(tree));
    const head = Buffer.alloc(16);
    head.writeUInt32LE(4, 0);
    head.writeUInt32LE(json.length + 8, 4);
    head.writeUInt32LE(json.length + 4, 8);
    head.writeUInt32LE(json.length, 12);
    return Buffer.concat([head, json, ...blobs]);
}

describe("reading Discord's host package", () => {
    it("a full.distro is one brotli stream holding a tar: every entry, a long name too, fed in any chunk sizes", () => {
        const long = "files/" + "x".repeat(120) + "/updater_launcher.exe";
        const raw = brotliDecompressSync(brotliCompressSync(tar([["delta_manifest.json", Buffer.from("{}")], ["files/resources/app.asar", Buffer.from("A".repeat(700))], [long, Buffer.from("MZ launcher")], ["files/empty", Buffer.alloc(0)]])));
        const seen: Array<{ name: string; size: number; data: string }> = [];
        let cur: { name: string; size: number; data: string } | null = null;
        const feed = tarReader({ onEntry: (name, size) => { cur = { name, size, data: "" }; }, onData: c => { cur!.data += c.toString(); }, onEnd: () => { seen.push(cur!); } });
        for (let i = 0; i < raw.length; i += 37) feed(raw.subarray(i, i + 37));
        expect(seen.map(e => [e.name, e.size])).toEqual([["delta_manifest.json", 2], ["files/resources/app.asar", 700], [long, 11], ["files/empty", 0]]);
        expect(seen[1]!.data).toBe("A".repeat(700));
    });

    it("app.asar unpacked: Discord's app_bootstrap files", () => {
        const files = readAsar(asar({ "package.json": '{"main":"bundle.js"}', "bundle.js": "exports.update=1", "splash/index.html": "<html>" }));
        expect(files.map(f => [f.path, f.data?.toString()])).toEqual([["package.json", '{"main":"bundle.js"}'], ["bundle.js", "exports.update=1"], ["splash/index.html", "<html>"]]);
    });

    it("what is kept: the asars, the native update pieces (as strings), small text; never the big binaries or locales", () => {
        expect(keepKind("files/resources/app.asar", 4e6)).toBe("asar");
        expect(keepKind("files/core.asar", 2e6)).toBe("asar");
        expect(keepKind("files/updater.node", 5e6)).toBe("native");
        expect(keepKind("files/updater_bootstrap.exe", 6e6)).toBe("native");
        expect(keepKind("files/Discord.app/Contents/launcher/Discord.app/Contents/MacOS/Discord", 3e6)).toBe("native");
        expect(keepKind("files/resources/build_info.json", 175)).toBe("text");
        expect(keepKind("files/Discord.exe", 2e8)).toBe(null);
        expect(keepKind("files/locales/de.json", 100)).toBe(null);
        expect(printableStrings(Buffer.from("\x00\x01discord-launcher-capability-version=1;\x00ab\x00--processStartAndWait\x00"))).toEqual(["discord-launcher-capability-version=1;", "--processStartAndWait"]);
    });

    it("what was added, removed and changed between the two hosts (Stable 9270 -> 9275 added updater_bootstrap.exe)", () => {
        const a = "files/updater_launcher.exe\t649144\taaa\nfiles/resources/app.asar\t4208116\tbbb\nfiles/gone.dll\t1\tccc\n";
        const b = "files/updater_launcher.exe\t677304\tddd\nfiles/resources/app.asar\t4208116\tbbb\nfiles/updater_bootstrap.exe\t6420920\teee\n";
        expect(fileChanges(a, b)).toEqual(["+ files/updater_bootstrap.exe (6420920 bytes)", "- files/gone.dll (1 bytes)", "~ files/updater_launcher.exe (649144 -> 677304 bytes)"]);
    });
});

describe("the brief and the decision", () => {
    it("the brief asks about every path the run exercises, and 'other'", () => {
        const b = hostBrief({ channel: "stable", os: "win", oldV: "1.0.9270", newV: "1.0.9275", code: "code", cases: ["cold", "running", "tray", "killed"], sizes: { host: 1, core: 2 } });
        for (const c of PATH_IDS) expect(b).toContain(`${c}:`);
        expect(b).toContain("1.0.9270 -> 1.0.9275");
        expect(b).toContain("installer/scripts/vencordRewrites.mjs");
    });

    it("what could not be fetched is told to the model, never left to look unchanged (review of 7b78ff0, c)", () => {
        const args = { channel: "canary", os: "win", oldV: "1.0.1440", newV: "1.0.1441", code: "code", cases: ["cold"], sizes: { host: 1, core: 0 } };
        expect(hostBrief(args)).not.toContain("WHAT COULD NOT BE FETCHED");
        const b = hostBrief({ ...args, notes: ["old: discord_desktop_core: no package found for host 1.0.1440"] });
        expect(b).toContain("WHAT COULD NOT BE FETCHED");
        expect(b).toContain("old: discord_desktop_core: no package found for host 1.0.1440");
    });

    it("a good answer is READ with its mustCover", () => {
        const r = decideReading(JSON.stringify({ changed: [{ area: "shortcuts", what: "repointed to the root launcher", evidence: "bundle.js repointSquirrelShortcutsToLauncher" }], touchesSubline: true, paths: [{ id: "tray", changed: true, why: "the next start goes through the launcher" }], mustCover: ["tray", "tray"], summary: "Shortcuts now start Discord's launcher." }));
        expect(r).toMatchObject({ result: "READ", mustCover: ["tray"], touchesSubline: true });
    });

    it("A FAILED JUDGE NEVER PASSES: no answer, empty, not JSON, a missing field, a path that does not exist", () => {
        for (const raw of [null, "", "  ", "not json", "[]", JSON.stringify({ paths: [], mustCover: [], summary: "x" }), JSON.stringify({ changed: [], touchesSubline: false, paths: [], mustCover: ["phoenix"], summary: "x" }), JSON.stringify({ changed: [], touchesSubline: false, paths: [], mustCover: [], summary: " " })]) {
            expect(decideReading(raw).result, String(raw)).toBe("JUDGE-FAILED");
        }
    });
});

describe("the local update endpoint (Discord's NEW_UPDATE_ENDPOINT setting)", () => {
    it("held: the newest-host manifest is the held one; everything else and everything after release goes to Discord", () => {
        expect(routeRequest("/distributions/app/manifests/latest?channel=stable&platform=win&arch=x64", "hold")).toBe("hold");
        expect(routeRequest("/distributions/app/manifests/latest/?channel=stable", "hold")).toBe("hold");
        expect(routeRequest("/distributions/app/manifests/latest?channel=stable", "released")).toBe("proxy");
        expect(routeRequest("/distributions/app/manifests/1.0.9275", "hold")).toBe("proxy");
        expect(routeRequest("/api/updates/stable", "hold")).toBe("proxy");
    });

    it("a real server: serves the held manifest, then passes Discord's answer through after release", async () => {
        const asked: string[] = [];
        const fake = (async (url: string) => { asked.push(url); return new Response(JSON.stringify({ full: { host_version: [1, 0, 9275] } }), { status: 200, headers: { "content-type": "application/json" } }); }) as unknown as typeof fetch;
        const ep = await startEndpoint({ hold: { full: { host_version: [1, 0, 9274] } }, upstream: "https://updates.example", fetchImpl: fake });
        try {
            const url = `${ep.url}distributions/app/manifests/latest?channel=stable&platform=win&arch=x64`;
            expect(((await (await fetch(url)).json()) as any).full.host_version).toEqual([1, 0, 9274]);
            expect(asked).toEqual([]);
            ep.release();
            expect(((await (await fetch(url)).json()) as any).full.host_version).toEqual([1, 0, 9275]);
            expect(asked).toEqual(["https://updates.example/distributions/app/manifests/latest?channel=stable&platform=win&arch=x64"]);
            expect(ep.requests.map(r => [r.route, r.status])).toEqual([["hold", 200], ["proxy", 200]]);
        } finally {
            await ep.close();
        }
    });
});
