/**
 * The 0.2.8 documents the owner acts on: the real-machine test sheet, the
 * release notes and the owner steps. The owner tests by hand from the sheet,
 * so a sheet that expects the wrong thing fails a correct build (or passes a
 * broken one). Every expected sentence here is the plugin's own copy
 * (upgradeCopy.ts, settingsCopy.ts), and every REAL case of the spec's case
 * table has a section.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { SETTINGS_COPY } from "../../src/userplugins/vcTranslate/settingsCopy";
import { ACCOUNT_COPY, LINK_COPY, NAMES_COPY, UPGRADE_COPY } from "../../src/userplugins/vcTranslate/upgradeCopy";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const read = (...path: string[]) => readFileSync(join(ROOT, ...path), "utf8");
const SHEET = read("docs", "RELEASE-TESTS-0.2.8.md");
const SPEC = read("docs", "superpowers", "specs", "2026-10-14-subline-0.2.8-design.md");
const NOTES = read("docs", "release-notes", "v0.2.8.md");
const BACKLOG = read("docs", "BACKLOG.md");
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? `{${k}}`);
/** One numbered section of the sheet, folded. */
const section = (n: number) => {
    const start = SHEET.search(new RegExp(`^## ${n}\\. `, "m"));
    const rest = SHEET.slice(start + 1);
    const next = rest.search(/^## \d+\. /m);
    expect(start, `section ${n}`).toBeGreaterThan(-1);
    return (next < 0 ? SHEET.slice(start) : SHEET.slice(start, start + 1 + next)).replace(/\s+/g, " ");
};

describe("the 0.2.8 test sheet covers every REAL case of the spec's table", () => {
    const realCases = [...SPEC.matchAll(/^\| (\d+) \|[^\n]*\|([^|\n]*REAL[^|\n]*)\|$/gm)].map(m => Number(m[1]));
    const covered = new Set([...SHEET.matchAll(/^## \d+\. .*\(cases? ([\d, ]+)\)$/gm)].flatMap(m => m[1]!.split(",").map(s => Number(s.trim()))));

    it("finds the REAL rows in the spec (the table is read, not assumed)", () => {
        expect(realCases).toEqual([2, 4, 9, 12, 13, 14, 15, 16, 26, 30]);
    });

    it("names each REAL case in a section heading", () => {
        for (const n of realCases) expect(covered.has(n), `case ${n}`).toBe(true);
    });

    it("is not a draft any more", () => {
        expect(SHEET).not.toMatch(/DRAFT/);
    });
});

describe("the prior payer (spec decisions 2 to 4, cases 2 and 9)", () => {
    const s3 = () => section(3);

    it("keeps translating and shows the mustLink bar, never the block", () => {
        expect(s3()).toContain(`The bar "${LINK_COPY.mustLinkNotice}"`);
        expect(s3()).toContain("≈ lines still come (the plan from before 0.2.8)");
        expect(s3()).not.toContain(LINK_COPY.notice + "\"");
        expect(s3()).not.toMatch(/Nothing translates/);
    });

    it("shows the account confirm before Link, and \"Use another account\" binds nothing", () => {
        expect(s3()).toContain(`"${fill(ACCOUNT_COPY.confirmTitle, { name: "O" })}"`);
        expect(s3()).toContain(`"${fill(ACCOUNT_COPY.yes, { name: "O" })}" and "${ACCOUNT_COPY.other}"`);
        expect(s3()).toContain(`"${ACCOUNT_COPY.otherBody}"`);
        expect(s3()).toContain(`"${fill(ACCOUNT_COPY.confirmTitle, { name: "M" })}". Press "${fill(ACCOUNT_COPY.yes, { name: "M" })}"`);
    });

    it("checks the plan works on BOTH accounts before any link, and after a restart", () => {
        const text = s3();
        const o = text.indexOf("Discord opens as O.");
        const restart = text.indexOf("Quit Discord and open it again, still as O.");
        const m = text.indexOf("Switch to M. Expected: ≈ lines still come.");
        const link = text.indexOf("then Authorize. Expected: \"" + fill(LINK_COPY.linked, { name: "M" }) + "\"");
        expect(o).toBeGreaterThan(-1);
        expect(restart).toBeGreaterThan(o);
        expect(m).toBeGreaterThan(restart);
        expect(link).toBeGreaterThan(m);
    });

    it("a Cancel at Authorize keeps the plan working", () => {
        expect(s3()).toContain("Press Cancel. Expected: ≈ lines still come.");
    });

    it("the installer's last screen is the proven one", () => {
        expect(s3()).toContain("\"Checking that Subline starts in it…\", then \"Subline is running in Discord\"");
    });
});

describe("the other account on the same computer (cases 4 and 10)", () => {
    it("sees where the plan is, with local names", () => {
        expect(section(4)).toContain(`the bar "${fill(ACCOUNT_COPY.planElsewhere, { name: "M" })}"`);
        expect(section(4)).toContain(`"${SETTINGS_COPY.plan.notLinked}"`);
    });

    it("a Cancel at Authorize on an account with no plan translates nothing", () => {
        expect(section(4)).toContain("Press Cancel. Expected: nothing translates.");
    });

    it("never asks to press a Copy button (there is none, settings.ts)", () => {
        expect(SHEET).not.toMatch(/press Copy/i);
        expect(section(4)).toContain(`"${SETTINGS_COPY.plan.codeLabel}"`);
    });
});

describe("codes and buying name the account first (decision 2, case 20)", () => {
    it("Enter a code asks the confirm, then refuses another account's code", () => {
        const s6 = section(6);
        expect(s6).toContain(`Press "${UPGRADE_COPY.enterCodeButton}". Expected: "${fill(ACCOUNT_COPY.confirmTitle, { name: "O" })}"`);
        expect(s6).toContain(`"${UPGRADE_COPY.codeOnOtherAccount}"`);
        expect(s6).toContain(`"${UPGRADE_COPY.purchasedNotice}"`);
    });

    it("Add AI asks the confirm before the payment page", () => {
        const s6 = section(6);
        const ai = s6.indexOf(`"${UPGRADE_COPY.monthlyButton}"`);
        expect(ai).toBeGreaterThan(-1);
        expect(s6.indexOf(fill(ACCOUNT_COPY.confirmTitle, { name: "O" }), ai)).toBeGreaterThan(ai);
        expect(s6.indexOf("The payment page opens", ai)).toBeGreaterThan(s6.indexOf(fill(ACCOUNT_COPY.confirmTitle, { name: "O" }), ai));
    });

    it("the add-on offers the app once there is a plan", () => {
        expect(section(6)).toContain(`"${SETTINGS_COPY.plan.appPrompt} ${SETTINGS_COPY.plan.appLink}"`);
    });
});

describe("the second computer and the app after the add-on (cases 13 and 14)", () => {
    it("Windows links O by itself, with no window", () => {
        const s9 = section(9);
        expect(s9).toContain(`Switch to O. Expected, within a few seconds and with no window: "${fill(LINK_COPY.linked, { name: "O" })}"`);
        expect(s9).not.toMatch(/Switch to O: Link, Authorize/);
    });

    it("Windows with a plan from before asks the confirm for M; without one, M links by itself", () => {
        const s9 = section(9);
        expect(s9).toContain(`the bar "${LINK_COPY.mustLinkNotice}"`);
        expect(s9).toContain(`"${fill(ACCOUNT_COPY.confirmTitle, { name: "M" })}"`);
        expect(s9).toContain("This computer had no plan:** expected, within a few seconds and with no window");
    });

    it("the Mac shows O's plan bought in the browser, with no Buy", () => {
        const s7 = section(7);
        // The 0.2.8 sheet tests the 0.2.8 card's words, which the AI-only
        // card (0.2.9: the plan line is the ✦ button's hover text) no longer has.
        expect(s7).toContain(`"Plan: Automatic + AI."`);
        expect(s7).toContain(`No "Buy Automatic", no "Add AI"`);
        // O bought in the add-on (section 6) before the app is checked (section 7).
        expect(SHEET.indexOf("## 6. Browser add-on, account O")).toBeLessThan(SHEET.indexOf("## 7. Mac: O after buying in the browser"));
    });
});

describe("names and pronouns (cases 26 and 30)", () => {
    it("Automatic: the hover line and no ✦; AI: the ✦ button", () => {
        expect(section(6)).toContain(`Discord's tooltip shows "${NAMES_COPY.label}" and the name in Latin letters. No ${NAMES_COPY.aiGlyph} button.`);
        expect(section(7)).toContain(`with a ${NAMES_COPY.aiGlyph} button`);
    });

    it("the profile card shows the translation and the pronouns", () => {
        expect(section(7)).toContain("Open M's profile card. Expected: under the name, small and grey");
        expect(section(7)).toContain("he/him");
    });

    it("the toggle is the Settings title", () => {
        expect(section(7)).toContain(`turn off "${SETTINGS_COPY.translateNames.title}"`);
    });
});

describe("the relay unreachable (case 12)", () => {
    it("the stored plan works offline, and a link pressed offline changes nothing", () => {
        const s5 = section(5);
        expect(s5).toContain(`"${SETTINGS_COPY.plan.notLinked}"`);
        expect(s5).toContain(`"${LINK_COPY.unreachable}"`);
        expect(s5).toContain("no bar, ≈ lines still come");
    });
});

describe("the add-on can be left out (decision 1)", () => {
    it("says how to keep the zips off GitHub, not only the notes line", () => {
        expect(section(8)).toContain("pnpm release --win --no-addon");
        expect(section(8)).toContain("scripts/publish-release.sh --no-addon");
    });
});

describe("the owner steps", () => {
    it("the portal steps include Public Bot off, the bot name and the Team (spec, Owner steps 1)", () => {
        const s1 = section(1);
        expect(s1).toContain("Public Bot off");
        expect(s1).toContain("Bot name `Subline`");
        expect(s1).toContain("Team");
    });

    it("the receipt email line is an owner step, in the sheet and the backlog (spec, Browser add-on 1)", () => {
        expect(section(1)).toContain("Also want it in the Discord app? Download Subline");
        const owner = BACKLOG.slice(BACKLOG.indexOf("## Owner, with the 0.2.8 release"));
        expect(owner.replace(/\s+/g, " ")).toContain("Also want it in the Discord app? Download Subline");
        expect(owner).toContain("Public Bot off");
        expect(owner).toContain("Team");
    });
});

describe("the sheet runs the right build in the right order", () => {
    it("deploys the relay and builds from the 0.2.8 folder, never the older main checkout", () => {
        expect(section(2)).toContain("cd ~/dev/subline-028/relay && npx wrangler deploy");
        expect(SHEET).not.toMatch(/cd ~\/dev\/discord-translate/);
    });

    it("deploys the relay before the build, and both before Discord runs 0.2.8", () => {
        const deploy = SHEET.indexOf("npx wrangler deploy");
        const build = SHEET.indexOf("pnpm release --win\n");
        expect(deploy).toBeGreaterThan(-1);
        expect(build).toBeGreaterThan(deploy);
        expect(SHEET.indexOf("## 3. ")).toBeGreaterThan(build);
    });

    it("the owner never opens a DMG: Claude puts the new Subline in Applications", () => {
        expect(SHEET).not.toMatch(/Install\s+`[^`]*\.dmg`/);
        expect(section(3)).toContain("Claude puts the new Subline in Applications");
    });
});

describe("the 0.2.7 checks that still matter", () => {
    it("the fast update ask uses the build id on disk, never a typed-in one", () => {
        // A made-up or feed id answers "staged" or "current" (helperKick.ts decideKick), never "kick".
        expect(SHEET).not.toMatch(/askHelperForUpdate\("[0-9a-f]{16}"/);
        expect(SHEET).toContain("Subline/mod/subline-mod.json");
        expect(SHEET.replace(/\s+/g, " ")).toContain("Only the on-disk id works");
    });

    it("keeps stay-until-proof, \"already set up\" with Subline running, the repair and the update ask", () => {
        const sheet = SHEET.replace(/\s+/g, " ");
        expect(sheet).toContain("Subline is installed. Discord is opening. Checking that Subline starts in it…");
        expect(sheet).toContain("Expected: \"Subline is already set up\", and \"Subline is running in Discord.");
        expect(sheet).toContain("\"Adding Subline to Discord again…\"");
        expect(sheet).toContain("Expected: `'kick'`.");
    });

    it("the open-Discord repair check allows the proven \"already set up\" (flow.ts resumeUnfinished)", () => {
        const sheet = SHEET.replace(/\s+/g, " ");
        expect(sheet).toContain("\"Subline is already set up\" and \"Subline is running in Discord. …\" (Subline is proven running in this Discord)");
        expect(sheet).toContain("\"Subline is installed, but the Discord that is open started without it. Discord has to restart to start Subline. Subline can quit it for you and open it again.\"");
    });
});

describe("the relay blocked for case 12", () => {
    it("blocks both IPv4 and IPv6 (relay.subline.page has both)", () => {
        expect(section(5)).toContain("127.0.0.1 relay.subline.page");
        expect(section(5)).toContain("::1 relay.subline.page");
    });
});

describe("the 0.2.8 release notes", () => {
    it("name every user-facing feature: names and pronouns, Move my plan, Pay on another device", () => {
        expect(NOTES).toContain("**Names and pronouns.**");
        expect(NOTES).toContain("**Move my plan.**");
        expect(NOTES).toContain("**Pay on another device.**");
        expect(NOTES).toContain("**Subline in Chrome.**");
        expect(NOTES).toContain("**Your settings follow your account.**");
        expect(NOTES).not.toContain("Firefox");
    });

    it("tell a payer from before that Subline keeps working", () => {
        expect(NOTES.replace(/\s+/g, " ")).toContain("If you had a plan before, Subline keeps working.");
    });

    it("keep the words plain", () => {
        for (const text of [NOTES, SHEET]) {
            expect(text).not.toContain("—");
            expect(text).not.toMatch(/\b(free|trial)\b/i);
            expect(text).not.toMatch(/VcTranslate|\bPlugins\b/);
        }
    });
});

describe("RELEASING.md: the fast-fix route for a patch-only change (patch safety net item 5)", () => {
    const releasing = read("docs", "RELEASING.md");
    const start = releasing.search(/^### Fast fix: a patch-only change$/m);
    const bodyAt = releasing.indexOf("\n", start) + 1;
    const end = releasing.slice(bodyAt).search(/^#{2,3} /m);
    const fast = start < 0 ? "" : releasing.slice(start, end < 0 ? undefined : bodyAt + end);
    const flat = fast.replace(/\s+/g, " ");

    it("exists", () => {
        expect(start).toBeGreaterThan(-1);
    });

    it("says when the route is allowed, and that main-process, installer or relay changes take the full route", () => {
        expect(fast).toContain("git diff --name-only");
        expect(fast).toContain("surfaces/patches.ts");
        for (const f of ["native.ts", "helperKick.ts", "statusFile.ts", "stagedBuild.ts", "installer/", "relay/"]) expect(fast).toContain(f);
    });

    it("names the three channel commands", () => {
        expect(fast).toContain("node scripts/checkPatches.mjs\n");
        expect(fast).toContain("node scripts/checkPatches.mjs --channel ptb");
        expect(fast).toContain("node scripts/checkPatches.mjs --channel canary");
    });

    it("runs every suite", () => {
        for (const cmd of ["pnpm -s stamp", "pnpm build:mod", "pnpm build:web", "pnpm typecheck", "pnpm test", "npx vitest run", "npx tsc --noEmit -p .", "node scripts/buildSite.mjs --check"]) expect(fast).toContain(cmd);
    });

    it("lists the real-machine tests it skips, with the reason, and the one it keeps", () => {
        expect(flat).toMatch(/Skipped: .*RELEASE-TESTS\.md.*B\. .*D\. .*E\. .*F\./);
        expect(flat).toContain("Vencord loads the plugin in the renderer");
        expect(flat).toContain("only after Discord has started");
        expect(flat).toMatch(/Kept: .*restart Discord Stable once/);
    });

    it("says how it reaches users in about an hour, and what to do for the browser add-on", () => {
        expect(flat).toMatch(/about 1 hour/);
        expect(flat).toContain("ASK_FOR_UPDATE_");
        expect(flat).toMatch(/kicks the helper/);
        expect(flat).toMatch(/store review/i);
        expect(flat).toMatch(/Feature switches/);
    });

    it("keeps the words plain: no em dash", () => {
        expect(fast).not.toContain("—");
    });
});
