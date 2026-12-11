import { describe, expect, it } from "vitest";

import settings from "../settings";
import { SETTINGS_COPY } from "../settingsCopy";
import { TASTE_CAP } from "../taste";
import {
    ACCOUNT_COPY, AI_ANNUAL_CENTS, AI_LIFETIME_CENTS, AI_MONTHLY_CENTS, annualSavingPercent, CHROME_REVIEWS_URL, CHROME_STORE_URL, ELSEWHERE_COPY, FALLBACK_COPY, formatUsd,
    HEARD_COPY, LINK_COPY, MOVE_COPY, PLAN_COPY, REVIEW_COPY, SHARE_COPY, SUPPORT_EMAIL, UPGRADE_COPY, WHATS_NEW_URL
} from "../upgradeCopy";
import { STORE_URLS } from "../../../../scripts/storeLinks.mjs";

/** Every string in a (nested) copy object. */
function strings(v: unknown): string[] {
    if (typeof v === "string") return [v];
    if (v && typeof v === "object") return Object.values(v).flatMap(strings);
    return [];
}

/**
 * There is no free tier and no trial any more (entitlement.ts). Nothing the
 * reader sees may still promise one, and nothing may send them to a Vencord
 * "Plugins" page that no user can see.
 */
describe("the copy after the free tier", () => {
    const all = [
        ...strings(UPGRADE_COPY),
        ...strings(PLAN_COPY),
        ...strings(SETTINGS_COPY),
        ...strings(LINK_COPY),
        ...strings(ACCOUNT_COPY),
        ...strings(FALLBACK_COPY),
        ...strings(MOVE_COPY),
        ...strings(ELSEWHERE_COPY),
        ...strings(SHARE_COPY),
        ...strings(REVIEW_COPY),
        ...strings(HEARD_COPY),
        ...settings.def.engine.options.map((o: { label: string }) => o.label)
    ];

    it("says nothing about a trial or a free plan", () => {
        for (const s of all) {
            expect(s).not.toMatch(/trial/i);
            expect(s).not.toMatch(/free (plan|week|install)/i);
            expect(s).not.toMatch(/free trial/i);
        }
    });

    it("never says free or trial, anywhere in the copy or a setting's text", () => {
        // "frees up" (a computer slot, the owner's sentence) is a verb, not a price.
        for (const s of [...all, ...strings(settings.def)]) {
            expect(s).not.toMatch(/\bfree\b/i);
            expect(s).not.toMatch(/\btrial/i);
        }
        expect(UPGRADE_COPY.earlyNotice).toBe("Thanks for being early. Your 7 days of AI ✦ start with your first translation.");
    });

    it("never points at Vencord's Plugins page, and has no em dash", () => {
        for (const s of all) {
            expect(s).not.toMatch(/\bplugins?\b|VcTranslate/i);
            expect(s).not.toContain("—");
        }
    });

    it("uses the owner's exact sentences for codes and the 3-computer limit", () => {
        expect(UPGRADE_COPY.codeClaimed).toBe("This code has been fully claimed.");
        expect(UPGRADE_COPY.codeNotFound).toBe("That code doesn't exist. Check it against your receipt email. If it still does not work, write to support@subline.page.");
        expect(UPGRADE_COPY.codeAlready).toBe("Already yours.");
        expect(UPGRADE_COPY.codeUnreachable).toBe("Can't reach Subline right now. Try again in a minute.");
        expect(UPGRADE_COPY.deviceLimit).toBe("This code is on 3 computers already. It frees up after 30 days unused, or email support@subline.page for a reset.");
        expect(UPGRADE_COPY.enterCodeButton).toBe("Enter a code");
        expect(UPGRADE_COPY.activateButton).toBe("Activate");
    });

    it("0.2.9: nothing sells Automatic or ≈ any more", () => {
        const all = JSON.stringify([UPGRADE_COPY, SETTINGS_COPY]);
        expect(all).not.toContain("4.99");
        expect(all).not.toMatch(/Automatic/);
        expect(all).not.toContain("Add AI");
        expect(all).not.toContain("≈");
    });
});

describe("the Windows test round's wording", () => {
    it("uses the owner's exact strings", () => {
        // 0.2.8: a plan follows the Discord account, not the computer.
        expect(UPGRADE_COPY.activateNotice).toBe("Subline isn't active on this Discord account yet.");
        expect(UPGRADE_COPY.activateButton).toBe("Activate");
        expect(UPGRADE_COPY.enterCodeButton).toBe("Enter a code");
        expect(UPGRADE_COPY.codeSubtitle).toBe("A server code, or the code from your purchase email.");
        // P3: the prices are the buttons.
        expect(UPGRADE_COPY.monthlyButton).toBe("$1.99 a month");
        // 0.2.15 prices (owner, 2026-12): $9.99 a year, and $19.99 once for good.
        expect(UPGRADE_COPY.annualButton).toBe("$9.99 a year · Save 58%");
        expect(UPGRADE_COPY.lifetimeButton).toBe("$19.99 once, for good");
        expect(UPGRADE_COPY.couponHint).toBe("Coupon? Pick $1.99 a month, then enter it on the payment page.");
        // 0.2.9 spec, decisions 6 and 11.
        expect(UPGRADE_COPY.paymentPending).toBe("Payment on its way");
        expect(UPGRADE_COPY.popoverPreview.replace("{n}", "4")).toBe("Translate with AI (4 left today)");
        expect(UPGRADE_COPY.popoverUpgrade).toBe("No AI translations left today · Subscribe");
    });

    it("0.2.9: the ✦ button and the plan messages use the spec's exact words", () => {
        // Decision 11, the hover texts.
        expect(PLAN_COPY.daysLeft.replace("{n}", "2")).toBe("AI translation on · 2 days left");
        expect(PLAN_COPY.on).toBe("AI translation on");
        expect(PLAN_COPY.notStarted.replace("{n}", "3")).toBe("AI translation on · 3 days from your first translation");
        expect(PLAN_COPY.off).toBe("Translation is off · Subscribe to turn it on");
        expect(PLAN_COPY.pending).toBe("Payment on its way");
        // Decision 12.
        expect(PLAN_COPY.lastDay).toBe("Your AI translation ends tomorrow. Keep it for $1.99 a month, $9.99 a year, or $19.99 once.");
        expect(PLAN_COPY.subscribe).toBe("Subscribe");
        expect(PLAN_COPY.later).toBe("Later");
        expect(`${PLAN_COPY.endedTitle.replace("{n}", "3")} ${PLAN_COPY.endedBody}`)
            .toBe("Your 3 days of AI translation have ended. Subscribe to keep reading every message in your language.");
        expect(PLAN_COPY.notNow).toBe("Not now");
        // Decision 13.
        // The owner's words, 2026-10-25.
        expect(PLAN_COPY.update.buyer).toBe("Your plan now includes AI ✦ on everything, at no extra cost.");
        expect(PLAN_COPY.update.promoKept).toBe("Every translation is AI ✦ now.");
        expect(PLAN_COPY.update.promo).toBe("Your server code gives you 30 days of AI from your first translation.");
        expect(PLAN_COPY.welcomeTitle).toBe("Welcome to Subline");
        expect(PLAN_COPY.update.noPlan).toBe("Your {n} days of AI translation start with the next message it translates.");
        expect(WHATS_NEW_URL).toBe("https://github.com/subline-page/subline/releases");
        // The hidden ceiling is never a number (decision 5): no hover text carries one but the days.
        for (const t of [PLAN_COPY.on, PLAN_COPY.off, PLAN_COPY.pending, PLAN_COPY.link]) expect(t).not.toMatch(/\d/);
    });

    it("0.2.9: the ✦ pipeline's own lines are plain and follow the copy rules", () => {
        const lines = [
            UPGRADE_COPY.waitingLine, UPGRADE_COPY.waitingTitle, UPGRADE_COPY.failedLine, UPGRADE_COPY.failedTitle,
            UPGRADE_COPY.aiPaused, UPGRADE_COPY.aiPausedButton
        ];
        expect(UPGRADE_COPY.aiPaused).toBe("Translation is paused until tomorrow.");
        expect(UPGRADE_COPY.waitingTitle).toBe("No answer yet. Subline asks again by itself.");
        for (const line of lines) {
            // Spec copy rules: never these words, no em dash, and no number
            // for the hidden ceiling.
            expect(line).not.toMatch(/\bfree\b|\btrial\b|VcTranslate|\bplugins?\b|Google|≈|—|\d/i);
        }
    });

    it("has no old price left anywhere in the plugin's copy", () => {
        const all = JSON.stringify(UPGRADE_COPY);
        expect(all).not.toContain("2.49");
        expect(all).not.toContain("4 months");
        expect(all).toContain("$1.99 a month");
        expect(all).toContain("Save 58%");
        // The yearly price before 0.2.15 is gone from every button.
        expect(all).not.toContain("$19.99 a year");
        expect(all).not.toContain("months free");
    });

    it("never claims a bigger yearly saving than the prices give", () => {
        const yearOfMonths = 12 * AI_MONTHLY_CENTS;
        const saved = yearOfMonths - AI_ANNUAL_CENTS;
        expect(UPGRADE_COPY.monthlyButton).toBe(`$${(AI_MONTHLY_CENTS / 100).toFixed(2)} a month`);
        const m = /^\$(\d+\.\d\d) a year · Save (\d+)%$/.exec(UPGRADE_COPY.annualButton);
        expect(Number(m?.[1])).toBe(AI_ANNUAL_CENTS / 100);
        const pct = Number(m?.[2]);
        expect(pct).toBeGreaterThan(0);
        expect(pct * yearOfMonths).toBeLessThanOrEqual(saved * 100);
        expect(annualSavingPercent(199, 1999)).toBe(16);
    });

    it("the review request's store page is the site's Chrome link, to the letter (scripts/storeLinks.mjs)", () => {
        expect(CHROME_STORE_URL).toBe(STORE_URLS.chrome);
        expect(CHROME_REVIEWS_URL).toBe(`${STORE_URLS.chrome}/reviews`);
        expect(new URL(CHROME_REVIEWS_URL).hostname).toBe("chromewebstore.google.com");
    });

    it("the share image, the review request and the heard question: no price, no stars, no reward, nothing about DMs", () => {
        for (const s of [...strings(SHARE_COPY), ...strings(REVIEW_COPY), ...strings(HEARD_COPY)]) {
            expect(s).not.toMatch(/\$|\bstars?\b|★|reward|discount|\bDMs?\b/i);
        }
        expect(SHARE_COPY.footer).toBe("✦ Translated by Subline · subline.page");
    });

    it("formats a price in cents the way the buttons show it, whatever it is handed", () => {
        expect(formatUsd(199)).toBe("$1.99");
        expect(formatUsd(1999)).toBe("$19.99");
        // Worst cases: whole dollars, single cents, a fraction of a cent, nonsense.
        expect(formatUsd(200)).toBe("$2.00");
        expect(formatUsd(5)).toBe("$0.05");
        expect(formatUsd(0)).toBe("$0.00");
        expect(formatUsd(199.4)).toBe("$1.99");
        expect(formatUsd(-50)).toBe("$0.00");
        expect(formatUsd(Number.NaN)).toBe("$0.00");
        expect(formatUsd(Number.POSITIVE_INFINITY)).toBe("$0.00");
    });

    it("the last-day notice names the same three prices as the plan panel's buttons, built from the cents", () => {
        const monthly = formatUsd(AI_MONTHLY_CENTS);
        const annual = formatUsd(AI_ANNUAL_CENTS);
        const once = formatUsd(AI_LIFETIME_CENTS);
        expect([AI_MONTHLY_CENTS, AI_ANNUAL_CENTS, AI_LIFETIME_CENTS]).toEqual([199, 999, 1999]);
        expect(UPGRADE_COPY.monthlyButton).toBe(`${monthly} a month`);
        expect(UPGRADE_COPY.annualButton.startsWith(`${annual} a year`)).toBe(true);
        expect(UPGRADE_COPY.lifetimeButton.startsWith(`${once} once`)).toBe(true);
        expect(PLAN_COPY.lastDay).toContain(`${monthly} a month`);
        expect(PLAN_COPY.lastDay).toContain(`${annual} a year`);
        expect(PLAN_COPY.lastDay).toContain(`${once} once`);
        // Still one short notice: the first sentence is unchanged, and no fourth price.
        expect(PLAN_COPY.lastDay.startsWith("Your AI translation ends tomorrow. ")).toBe(true);
        expect(PLAN_COPY.lastDay.match(/\$/g)).toHaveLength(3);
    });

    it("gives Automatic five ✦ previews a day", () => {
        expect(TASTE_CAP).toBe(5);
    });

    it("uses the re-audit's exact strings, matching the installer", () => {
        // 0.2.8: "Use this code?" is gone; the account confirm before the
        // code entry names the account the code joins (ACCOUNT_COPY).
        expect((UPGRADE_COPY as Record<string, unknown>).codeConfirmTitle).toBeUndefined();
        expect(UPGRADE_COPY.codeEmpty).toBe("Type or paste a code first.");
        expect(UPGRADE_COPY.deviceLimit).toBe("This code is on 3 computers already. It frees up after 30 days unused, or email support@subline.page for a reset.");
        // P10: Vencord opens no mailto: links, so the button copies the address.
        expect(UPGRADE_COPY.deviceLimitButton).toBe("Copy email");
        expect(UPGRADE_COPY.emailCopied).toBe("Email copied.");
        expect(SUPPORT_EMAIL).toBe("support@subline.page");
        expect(UPGRADE_COPY.earlyCheckingNotice).toBe("Checking your early-user access. This can take a minute.");
    });

    // The installer had the same rate-limit sentence until 0.2.8, when its code
    // screen went: codes are entered only inside Discord now.
    it("uses the third audit's strings: the rate-limit sentence and the coupon hint", () => {
        expect(UPGRADE_COPY.codeRateLimited).toBe("Too many codes tried from this network today. Try again after midnight UTC.");
        // P3: the owner's line, which replaced "Have a coupon? Pick Monthly...".
        expect(UPGRADE_COPY.couponHint).toBe("Coupon? Pick $1.99 a month, then enter it on the payment page.");
    });
});

describe("the 0.2.8 linking copy is the spec's", () => {
    it("the account confirm, word for word", () => {
        expect(ACCOUNT_COPY.confirmTitle).toBe("This plan will belong to @{name}");
        expect(ACCOUNT_COPY.confirmBody).toBe("Only this Discord account can use it. You can move it later from this account.");
        expect(ACCOUNT_COPY.yes).toBe("Yes, use @{name}");
        expect(ACCOUNT_COPY.other).toBe("Use another account");
        expect(ACCOUNT_COPY.otherBody).toBe("Switch to that account in Discord (click your avatar, bottom left), then open Subline's Settings.");
        expect(ACCOUNT_COPY.wrongAccount).toBe("Discord authorized another account, not @{name}. Nothing was changed.");
        expect(ACCOUNT_COPY.planElsewhere).toBe("Your Subline plan is on @{name} on this computer. Switch to that account to use it.");
        expect(ACCOUNT_COPY.planElsewhereLink).toBe("Your Subline plan is on @{name} on this computer. Switch to that account, or link this one if it has its own plan.");
    });

    it("the Link bar of a prior payer, Pay on another device, Move my plan, and You have this plan", () => {
        expect(LINK_COPY.mustLinkNotice).toBe("Link your Discord account to keep Subline on every computer");
        expect(ELSEWHERE_COPY.link).toBe("Pay on another device");
        expect(MOVE_COPY.settingsLink).toBe("Move my plan to another Discord account");
        expect(UPGRADE_COPY.alreadyAi).toBe("You have this plan.");
        expect(SETTINGS_COPY.plan.appPrompt).toBe("Also want it in the Discord app?");
        expect(SETTINGS_COPY.plan.appLink).toBe("Download Subline");
    });
});
