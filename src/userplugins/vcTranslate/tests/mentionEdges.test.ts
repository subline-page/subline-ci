import { describe, expect, it } from "vitest";

import { splitEdgeMentions, withEdgeMentions } from "../mentionEdges";
import { leastCpuMs } from "./cpu";

describe("splitEdgeMentions (spec 0.2.8, the mention case)", () => {
    it("a leading mention: the words are judged alone", () => {
        expect(splitEdgeMentions("<@1234567> balhin ubos")).toEqual({ lead: "<@1234567> ", core: "balhin ubos", trail: "" });
        expect(splitEdgeMentions("<@!1234567>, balhin ubos")).toEqual({ lead: "<@!1234567>, ", core: "balhin ubos", trail: "" });
    });

    it("several leading mentions, roles and everyone", () => {
        expect(splitEdgeMentions("<@1> <@2> <@&3> @everyone ja")).toEqual({ lead: "<@1> <@2> <@&3> @everyone ", core: "ja", trail: "" });
        expect(splitEdgeMentions("@here: kommt alle")).toEqual({ lead: "@here: ", core: "kommt alle", trail: "" });
    });

    it("a trailing mention", () => {
        expect(splitEdgeMentions("danke dir <@42>")).toEqual({ lead: "", core: "danke dir", trail: " <@42>" });
        expect(splitEdgeMentions("<@1> danke <@2>, <@3>")).toEqual({ lead: "<@1> ", core: "danke", trail: " <@2>, <@3>" });
    });

    it("a mention inside a sentence stays: it is part of the sentence", () => {
        expect(splitEdgeMentions("frag <@42> morgen")).toBeNull();
    });

    it("nothing but mentions, or no words left: judged as before", () => {
        expect(splitEdgeMentions("<@42>")).toBeNull();
        expect(splitEdgeMentions("<@1> <@2>")).toBeNull();
        expect(splitEdgeMentions("<@1> !!! ")).toBeNull();
        expect(splitEdgeMentions("<@1> 🙂")).toBeNull();
    });

    it("typed text that only looks like a mention is never cut (no guess where a name ends)", () => {
        expect(splitEdgeMentions("@danna balhin ubos")).toBeNull();
        expect(splitEdgeMentions("email me@here.com")).toBeNull();
        expect(splitEdgeMentions("ping me@here")).toBeNull();
        expect(splitEdgeMentions("@hereby I declare")).toBeNull();
    });

    it("no mention, or not a string: null, never a throw", () => {
        for (const v of ["hola", "", undefined, null, 5, {}]) expect(splitEdgeMentions(v)).toBeNull();
    });

    it("a long message with a mention at each end, and a pathological run of mentions, in linear time", () => {
        const long = `<@1> ${"palabra ".repeat(500)}<@2>`;
        expect(splitEdgeMentions(long)?.core).toBe("palabra ".repeat(500).trim());
        const many = `${"<@1> ".repeat(2000)}x${" <@2>".repeat(2000)}`;
        expect(splitEdgeMentions(many)?.core).toBe("x");
        expect(splitEdgeMentions(" , ".repeat(3000) + "<@1>")).toBeNull();
        // CPU, least of 3 (tests/cpu.ts): a loaded machine never turns this red; a quadratic scan still does.
        expect(leastCpuMs(() => { splitEdgeMentions(many); splitEdgeMentions(" , ".repeat(3000) + "<@1>"); }).ms).toBeLessThan(500);
    });
});

describe("withEdgeMentions", () => {
    it("puts the readable mentions back around the translation, one space apart", () => {
        expect(withEdgeMentions("@Danna Schmidt ", "move down", "")).toBe("@Danna Schmidt move down");
        expect(withEdgeMentions("@here:", "come all", "")).toBe("@here: come all");
        expect(withEdgeMentions("", "thanks", " @Ann")).toBe("thanks @Ann");
        expect(withEdgeMentions("", "thanks", "")).toBe("thanks");
    });
});
