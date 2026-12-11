import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    (globalThis as any).VencordNative = {
        pluginHelpers: {
            VcTranslate: {
                translateBatch: vi.fn(),
                readStagedBuildId: vi.fn().mockResolvedValue(null),
                relayStatus: vi.fn().mockResolvedValue({ ok: false, error: "status unavailable" })
            }
        }
    };
});

import plugin from "../index";
import { SURFACE_PATCHES } from "../surfaces/patches";
import { BUNDLE_SITES } from "./fixtures/discordBundleExcerpts";

/** Vencord's `\i` (an identifier), as its patcher expands it. */
function canon(match: RegExp): RegExp {
    const source = match.source.replaceAll(/(\\*)\\i/g, (m, lead: string) =>
        lead.length % 2 === 0 ? `${lead}(?:[A-Za-z_$][\\w$]*)` : m.slice(1));
    return new RegExp(source, match.flags);
}

describe("surface patches against Discord's current public bundle", () => {
    it("has the matched sites for every replacement", () => {
        const total = SURFACE_PATCHES.reduce((n, p) => n + p.replacement.length, 0);
        expect(BUNDLE_SITES).toHaveLength(total);
        // Minimal substrings only, never whole stretches of Discord's code.
        for (const e of BUNDLE_SITES) for (const site of e.sites) expect(site.length).toBeLessThan(200);
    });

    for (const ex of BUNDLE_SITES) {
        const patch = SURFACE_PATCHES[ex.patch];
        const r = patch.replacement[ex.replacement];
        it(`${patch.surface} [${ex.patch}.${ex.replacement}] matches each checked site once (${ex.sites.length} in module ${ex.module})`, () => {
            const re = canon(r.match);
            const once = new RegExp(re.source, re.flags.replace("g", "") + "g");
            for (const site of ex.sites) {
                expect([...site.matchAll(once)]).toHaveLength(1);
                // The replacement changes the code, and calls a method the plugin has.
                const replaced = site.replace(re, r.replace.replaceAll("$self", "P"));
                expect(replaced).not.toBe(site);
            }
            const called = [...r.replace.matchAll(/\$self\.(\w+)/g)].map(m => m[1]);
            for (const name of called) expect(typeof (plugin as any)[name], name).toBe("function");
        });
    }

    it("no patch is grouped, so one that stops matching never takes the others down", () => {
        for (const p of SURFACE_PATCHES) {
            expect((p as any).group).toBeUndefined();
            expect(p.find.length).toBeGreaterThan(8);
        }
    });

    it("the plugin ships exactly these patches", () => {
        expect((plugin as any).patches.map((p: any) => p.find)).toEqual(SURFACE_PATCHES.map(p => p.find));
    });

    it("wrapParser never throws while Discord loads its parser, whatever it is handed", () => {
        const wrap = (plugin as any).wrapParser;
        expect(wrap("topic", undefined)).toBeUndefined();
        expect(wrap("topic", 42)).toBe(42);
        const fn = () => ["parsed"];
        expect(typeof wrap("nonsense-kind", fn)).toBe("function");
        // Stopped plugin (no service): Discord's own output, untouched.
        const out = wrap("topic", fn)("Hallo zusammen");
        expect(out).toEqual(["parsed"]);
    });
});

describe("the profile status bubble patch", () => {
    // Pieces of the bubble module (394816, 2026-10-04) in their real order:
    // the status text element (built once, rendered in every copy), the
    // measuring effect's inputs, both return branches, and the outer component.
    const MODULE = [
        "ea=null!=r?(0,l.jsx)(f.E,{variant:\"text-sm/normal\",className:ex.qS,children:r}):null,es=void 0!==j&&null==n?null:null,",
        "eu=(0,l.jsxs)(\"div\",{className:ex.Qs,children:[er,eo]}),ec=(0,l.jsxs)(\"div\",{ref:O,className:a()(ex.Qs,ex.mj),children:[er,eo]}),ef=(0,l.jsxs)(\"div\",{ref:$,className:a()(ex.Qs,ex.m2,ex.mj),children:[er,eo]}),",
        "el({maxHeight:`${B?Math.min(w.current,b):n}px`})},[X,r,n,el,B,b,Z]);",
        "return null==y?" + "(0,l.jsxs)(l.Fragment,{children:[eh,(0,l.jsxs)(\"div\",{ref:M,className:a()(ex.kL,E),onMouseEnter:()=>{I({action:\"HOVER_CUSTOM_STATUS\"}),ei(!0)},onMouseLeave:()=>{ei(!1)},children:[eT,C?.(z),eS]})" + "]}):null;",
        "ev=i.forwardRef(function(e,t){let{user:n,disableToolbar:A=!1,...S}=e,C=(0,o.bG)([j.default],()=>j.default.getId()===n.id),",
        "I=!C&&!n.bot&&!A;if(g){let e=null!=R&&\"\"!==R?R:null;return(0,l.jsx)(E.f5,{value:h,children:(0,l.jsx)(ep,{emoji:c??null,text:e,statusLabel:L,placeholderText:d,ref:t,...S})" + "})}"
    ].join("");

    function patched(): string {
        const patch = SURFACE_PATCHES.find(p => p.find === "action:\"HOVER_CUSTOM_STATUS\"")!;
        let src = MODULE;
        for (const r of patch.replacement) src = src.replace(canon(r.match), r.replace);
        return src;
    }

    it("swaps the status text in the one element every copy renders (reference, clamped, full, visible)", () => {
        const src = patched();
        expect(src).toContain("className:ex.qS,children:$self.statusBubbleText(r,arguments[0])}):null,");
        // The copies still render that same element: nothing else changed.
        expect(src.match(/children:\[er,eo\]/g)).toHaveLength(3);
    });

    it("re-measures the bubble when a translation lands or a toggle flips", () => {
        expect(patched()).toContain("[X,r,n,el,B,b,Z,$self.useSurfaceVersion()]");
    });

    it("no status line under the bubble any more", () => {
        expect(patched()).not.toContain("statusLine");
    });

    it("marks the reader's own status and whose status it is on the props every branch passes on", () => {
        expect(patched()).toContain("if(S.sublineSelf=C,S.sublineUser=n?.id,g){");
    });
});

describe("the names and pronouns patches (0.2.8)", () => {
    /** The replaced text of the fixture site of patch `find`, replacement `i`. */
    function replaced(find: string, i = 0): string {
        const index = SURFACE_PATCHES.findIndex(p => p.find === find);
        const ex = BUNDLE_SITES.find(e => e.patch === index && e.replacement === i)!;
        const r = SURFACE_PATCHES[index].replacement[i];
        return ex.sites[0].replace(canon(r.match), r.replace.replaceAll("$self", "P"));
    }

    it("the message author name: both branches wrapped whole, with the shown name and the component's props", () => {
        expect(replaced("=\"SYSTEM_TAG\"", 0)).toBe(
            "P.messageAuthorName((0,s.jsx)(v.A,{userName:eA,displayNameStyles:el,effectDisplayType:eo?x.G.ANIMATED:x.G.PLAIN,loop:!0,shouldUnderlineOnHover:null!=q,textClassName:D.Mu}),K,arguments[0]):eA,\"data-text\":J+K,"
        );
        expect(replaced("=\"SYSTEM_TAG\"", 1)).toBe("):P.messageAuthorName(eA,K,arguments[0]),\"data-text\":J+K,");
    });

    it("a mention: the \"@name\" text, the name, and the mentioned user", () => {
        expect(replaced(".USER_MENTION)")).toMatch(/children:P\.mentionName\(`@\$\{M\?\?x\}`,M\?\?x,_\)$/);
    });

    it("no patch where the reader is PICKING a person: the member list, the DM list, voice channels", () => {
        const finds = SURFACE_PATCHES.map(p => p.find);
        for (const gone of ["QuestMembersListPopout", "PrivateChannel.renderAvatar", "#{intl::GUEST_NAME_SUFFIX})]"]) expect(finds, gone).not.toContain(gone);
        const replaces = SURFACE_PATCHES.flatMap(p => p.replacement.map(r => r.replace)).join("\n");
        expect(replaces).not.toMatch(/memberListName|dmListName|voiceUserName/);
    });

    it("the profile card: a line appended after the username and pronouns row, with the name block's props", () => {
        expect(replaced("onClickDisplayName:")).toMatch(/trailing:g\}\),P\.profileNameLine\(arguments\[0\]\)\]$/);
    });

    it("the profile card: Canary's extra row prop (onCreateTag, 2026-10-15) still gets the line, after trailing", () => {
        const index = SURFACE_PATCHES.findIndex(p => p.find === "onClickDisplayName:");
        const site = BUNDLE_SITES.find(e => e.patch === index && e.replacement === 0)!.sites[1];
        const r = SURFACE_PATCHES[index].replacement[0];
        expect(site.replace(canon(r.match), r.replace.replaceAll("$self", "P")))
            .toBe("(0,a.jsx)(I,{user:t,usernameIcon:c,pronouns:u,primaryGuild:f,contextGuildId:m,onClickUsername:r,onClose:p,onCreateTag:E,trailing:g}),P.profileNameLine(arguments[0])]");
    });

    it("every names replacement keeps Discord's code balanced, so a half-applied patch cannot exist", () => {
        const names = SURFACE_PATCHES.map((p, i) => [p, i] as const).filter(([p]) => p.surface.startsWith("names"));
        expect(names).toHaveLength(3);
        const count = (s: string, c: string) => [...s].filter(x => x === c).length;
        for (const [p, index] of names) {
            p.replacement.forEach((r, i) => {
                const site = BUNDLE_SITES.find(e => e.patch === index && e.replacement === i)!.sites[0];
                const out = site.replace(canon(r.match), r.replace.replaceAll("$self", "P"));
                for (const [open, close] of [["(", ")"], ["{", "}"], ["[", "]"]]) {
                    expect(count(out, open) - count(site, open), `${p.find} ${i} ${open}`).toBe(count(out, close) - count(site, close));
                }
                // The wrapped expression is Discord's own, whole: it is still in the output.
                expect(out.includes(site.match(canon(r.match))![1] ?? site)).toBe(true);
            });
        }
    });

    it("never a server, channel or role name: no names patch touches the guild, channel or role name code", () => {
        for (const p of SURFACE_PATCHES.filter(x => x.surface.startsWith("names"))) {
            for (const r of p.replacement) expect(r.match.source).not.toMatch(/guild\.name|channel\.name|roleName:\(|ROLE_MENTION/);
        }
    });
});
