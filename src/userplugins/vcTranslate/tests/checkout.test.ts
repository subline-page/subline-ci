import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import {
    AUTOMATIC_PRODUCT_ID, CHECKOUT_RETURN_URL, createCheckoutFlow, installHash, isConfiguredProduct, isDodoCheckoutUrl, PLAN_PRODUCTS, POLL_EVERY_MS,
    PENDING_SHOWN_FOR_MS, POLL_FOR_MS, reserveTab, SLOW_POLL_EVERY_MS, SLOW_POLL_FOR_MS, staticCheckoutUrl, type CheckoutDeps
} from "../checkout";

const BEARER = "free_" + "0".repeat(32);
// sha256("free_000...0") computed independently with node:crypto.
const HASH = "60cb7cc2bec25509";
const SESSION_URL = "https://checkout.dodopayments.com/session/cks_abc";

async function flush() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

type Fns = Pick<CheckoutDeps, "bearer" | "createCheckout" | "status" | "openExternal" | "onPurchase" | "staticLinkAllowed">;
/** The flow's dependencies as mocks, so a test can read their calls. */
type MockDeps = { [K in keyof Fns]: Mock<Fns[K]> } & Pick<CheckoutDeps, "onPendingChange">;

/** By default this install is linked to the signed-in account, so the static link may open (see "the static link names the account"). */
function deps(over: Partial<MockDeps> = {}): MockDeps {
    return {
        staticLinkAllowed: vi.fn<Fns["staticLinkAllowed"]>(() => true),
        bearer: vi.fn<Fns["bearer"]>(async () => BEARER),
        createCheckout: vi.fn<Fns["createCheckout"]>(async () => ({ ok: true, url: SESSION_URL })),
        status: vi.fn<Fns["status"]>(async () => ({ ok: true })),
        openExternal: vi.fn<Fns["openExternal"]>(),
        onPurchase: vi.fn<Fns["onPurchase"]>(() => true),
        ...over
    };
}

describe("the install hash", () => {
    it("is the first 16 hex of SHA-256 of the full bearer", async () => {
        expect(await installHash(BEARER)).toBe(HASH);
    });
});

describe("the static checkout link", () => {
    it("carries the product, the install hash as metadata and the return URL", () => {
        const url = new URL(staticCheckoutUrl("annual", HASH));
        expect(url.origin + url.pathname).toBe(`https://checkout.dodopayments.com/buy/${PLAN_PRODUCTS.annual}`);
        expect(url.searchParams.get("quantity")).toBe("1");
        expect(url.searchParams.get("metadata_install")).toBe(HASH);
        expect(url.searchParams.get("redirect_url")).toBe(CHECKOUT_RETURN_URL);
        // Marked as started from Discord, so the site says "go back to Discord".
        expect(CHECKOUT_RETURN_URL).toBe("https://subline.page/?from=discord");
        expect(staticCheckoutUrl("monthly", HASH)).toContain(`redirect_url=${encodeURIComponent("https://subline.page/?from=discord")}`);
    });

    it("uses the live product ids, and one constant for Automatic", () => {
        // 0.2.15: the one yearly product (now $9.99) and lifetime ($19.99 once), the
        // same ids as the relay's VARIANTS (relay/wrangler.jsonc).
        expect(PLAN_PRODUCTS).toEqual({
            automatic: AUTOMATIC_PRODUCT_ID, monthly: "pdt_0No1xmbcAqHdYAvt1RNPR",
            annual: "pdt_0No1yAve1ozdxryVGZvf6", lifetime: "pdt_0NtGsbJgkoAsEk1mNlanp"
        });
        for (const id of Object.values(PLAN_PRODUCTS)) expect(isConfiguredProduct(id)).toBe(true);
        expect(staticCheckoutUrl("automatic", HASH)).toContain(`/buy/${AUTOMATIC_PRODUCT_ID}?`);
    });
});

describe("which relay URLs may be opened", () => {
    it("accepts only https on a dodopayments.com host", () => {
        expect(isDodoCheckoutUrl(SESSION_URL)).toBe(true);
        expect(isDodoCheckoutUrl("https://test.checkout.dodopayments.com/session/x")).toBe(true);
        expect(isDodoCheckoutUrl("http://checkout.dodopayments.com/x")).toBe(false);
        expect(isDodoCheckoutUrl("https://evil.example/dodopayments.com")).toBe(false);
        expect(isDodoCheckoutUrl("https://dodopayments.com.evil.example/")).toBe(false);
        expect(isDodoCheckoutUrl("file:///etc/passwd")).toBe(false);
        expect(isDodoCheckoutUrl(42)).toBe(false);
    });
});

describe("the checkout flow", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    it("opens the session URL the relay returns", async () => {
        const d = deps();
        await createCheckoutFlow(d).start("monthly");
        expect(d.createCheckout).toHaveBeenCalledWith(BEARER, "monthly");
        expect(d.openExternal).toHaveBeenCalledWith(SESSION_URL);
    });

    for (const [why, createCheckout] of [
        ["the relay cannot be reached", vi.fn(async () => ({ ok: false as const, error: "fetch failed" }))],
        ["the relay call throws", vi.fn(async () => { throw new Error("IPC gone"); })]
    ] as const) {
        it(`falls back to the static link with the install hash when ${why}`, async () => {
            const d = deps({ createCheckout: createCheckout as any });
            await createCheckoutFlow(d).start("monthly");
            expect(d.openExternal).toHaveBeenCalledTimes(1);
            expect(d.openExternal.mock.calls[0][0]).toBe(staticCheckoutUrl("monthly", HASH));
        });
    }

    it("yearly and lifetime with the relay unreachable: the static link opens their real product (0.2.15)", async () => {
        for (const plan of ["annual", "lifetime"] as const) {
            const d = deps({ createCheckout: vi.fn(async () => ({ ok: false as const, error: "fetch failed" })) });
            await createCheckoutFlow(d).start(plan);
            expect(d.openExternal).toHaveBeenCalledTimes(1);
            expect(d.openExternal.mock.calls[0][0]).toBe(staticCheckoutUrl(plan, HASH));
            expect(d.openExternal.mock.calls[0][0]).toContain(`/buy/${PLAN_PRODUCTS[plan]}?`);
        }
    });

    for (const [why, createCheckout] of [
        ["the relay answers checkout unavailable",
            vi.fn(async () => ({ ok: false as const, error: "relay checkout: HTTP 503", errorCode: "checkout_unavailable", status: 503 }))],
        ["the relay answers any other error", vi.fn(async () => ({ ok: false as const, error: "relay checkout: HTTP 500", status: 500 }))],
        ["the relay returns a non-Dodo URL", vi.fn(async () => ({ ok: true as const, url: "https://evil.example/pay" }))]
    ] as const) {
        it(`opens nothing and says buying is unavailable when ${why}`, async () => {
            const d = deps({ createCheckout: createCheckout as any });
            const flow = createCheckoutFlow(d);
            expect(await flow.start("annual")).toBe("unavailable");
            expect(d.openExternal).not.toHaveBeenCalled();
            expect(flow.isPolling()).toBe(false);
        });
    }

    it("a payment still being confirmed (purchase_pending): opens nothing, never the static link, and waits for it", async () => {
        const d = deps({
            createCheckout: vi.fn(async () => ({ ok: false as const, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 })) as any
        });
        const flow = createCheckoutFlow(d);
        expect(await flow.start("annual")).toBe("purchase_pending");
        expect(d.openExternal).not.toHaveBeenCalled();
        expect(flow.isPolling()).toBe(true);
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(1);
    });

    it("purchase_pending while already waiting keeps the first wait's deadlines", async () => {
        let pending = false;
        const d = deps({
            createCheckout: vi.fn(async () => pending
                ? { ok: false as const, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 }
                : { ok: true as const, url: SESSION_URL }) as any
        });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(POLL_FOR_MS - POLL_EVERY_MS);
        pending = true;
        expect(await flow.start("annual")).toBe("purchase_pending");
        expect(d.openExternal).toHaveBeenCalledTimes(1);
        // Past the first 30 minutes: the slow cadence, not a fresh fast phase.
        const before = d.status.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2 * POLL_EVERY_MS);
        await vi.advanceTimersByTimeAsync(SLOW_POLL_EVERY_MS);
        expect(d.status.mock.calls.length - before).toBeLessThanOrEqual(2);
    });

    it("never opens the static link for a product that is still the placeholder", async () => {
        expect(isConfiguredProduct(PLAN_PRODUCTS.monthly)).toBe(true);
        expect(isConfiguredProduct("pdt_SOMETHING_PENDING")).toBe(false);
        const d = deps({ createCheckout: vi.fn(async () => ({ ok: false as const, error: "fetch failed" })) as any });
        const flow = createCheckoutFlow(d);
        const result = await flow.start("automatic");
        if (isConfiguredProduct(PLAN_PRODUCTS.automatic)) {
            expect(result).toBe(true);
        } else {
            expect(result).toBe("unavailable");
            expect(d.openExternal).not.toHaveBeenCalled();
        }
    });

    it("asks for the purchase every 5 seconds and hands it over once", async () => {
        let linked = false;
        const d = deps({
            status: vi.fn(async () => linked ? { ok: true, purchase: { code: " LK-1 ", plan: "monthly" } } : { ok: true })
        });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        expect(d.status).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(1);
        expect(d.status).toHaveBeenCalledWith(BEARER);
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(2);
        linked = true;
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.onPurchase).toHaveBeenCalledTimes(1);
        expect(d.onPurchase).toHaveBeenCalledWith({ code: "LK-1", plan: "monthly" });
        expect(flow.isPolling()).toBe(false);
        await vi.advanceTimersByTimeAsync(10 * POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(3);
    });

    it("keeps polling when a purchase is not saved, and stops once one is", async () => {
        let code = "LK-K1";
        const d = deps({
            status: vi.fn(async () => ({ ok: true, purchase: { code, plan: "monthly" as const } })),
            onPurchase: vi.fn((p: { code: string }) => p.code !== "LK-K1")
        });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(3 * POLL_EVERY_MS);
        expect(d.onPurchase).toHaveBeenCalledTimes(3);
        expect(flow.isPolling()).toBe(true);
        code = "LK-K2";
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.onPurchase).toHaveBeenLastCalledWith({ code: "LK-K2", plan: "monthly" });
        expect(flow.isPolling()).toBe(false);
        await vi.advanceTimersByTimeAsync(5 * POLL_EVERY_MS);
        expect(d.onPurchase).toHaveBeenCalledTimes(4);
    });

    it("keeps polling through a failed status call", async () => {
        const d = deps({ status: vi.fn(async () => { throw new Error("offline"); }) });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(3 * POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(3);
        expect(flow.isPolling()).toBe(true);
        flow.stop();
    });

    it("polls after the static fallback too", async () => {
        const d = deps({ createCheckout: vi.fn(async () => ({ ok: false as const, error: "down" })) });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(1);
        flow.stop();
    });

    it("slows to every 5 minutes after 30 minutes, for a purchase still pending", async () => {
        const d = deps();
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(POLL_FOR_MS);
        const n = d.status.mock.calls.length;
        expect(n).toBe(POLL_FOR_MS / POLL_EVERY_MS);
        expect(flow.isPolling()).toBe(true);
        await vi.advanceTimersByTimeAsync(SLOW_POLL_EVERY_MS - 1);
        expect(d.status.mock.calls.length).toBe(n);
        await vi.advanceTimersByTimeAsync(1);
        expect(d.status.mock.calls.length).toBe(n + 1);
        flow.stop();
    });

    it("still saves a purchase that lands an hour later, in the slow phase", async () => {
        let linked = false;
        const d = deps({ status: vi.fn(async () => linked ? { ok: true, purchase: { code: "LK-LATE", plan: "monthly" } } : { ok: true }) });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(60 * 60_000);
        expect(d.onPurchase).not.toHaveBeenCalled();
        linked = true;
        await vi.advanceTimersByTimeAsync(SLOW_POLL_EVERY_MS);
        expect(d.onPurchase).toHaveBeenCalledWith({ code: "LK-LATE", plan: "monthly" });
        expect(flow.isPolling()).toBe(false);
    });

    it("gives up after 48 hours", async () => {
        const d = deps();
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(SLOW_POLL_FOR_MS + SLOW_POLL_EVERY_MS);
        const n = d.status.mock.calls.length;
        expect(flow.isPolling()).toBe(false);
        await vi.advanceTimersByTimeAsync(10 * SLOW_POLL_EVERY_MS);
        expect(d.status.mock.calls.length).toBe(n);
    });

    it("stops on stop(), even with a status call in flight", async () => {
        let release!: (v: any) => void;
        const d = deps({ status: vi.fn(() => new Promise<any>(r => { release = r; })) });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        flow.stop();
        release({ ok: true, purchase: { code: "LK-1", plan: "monthly" } });
        await flush();
        await vi.advanceTimersByTimeAsync(10 * POLL_EVERY_MS);
        expect(d.onPurchase).not.toHaveBeenCalled();
        expect(d.status).toHaveBeenCalledTimes(1);
    });

    it("runs one poller at a time: choosing again restarts it", async () => {
        const d = deps();
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await flow.start("annual");
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.status).toHaveBeenCalledTimes(1);
        flow.stop();
    });
});

/**
 * P4. "Payment being confirmed" replaces the buy links only while the relay
 * says a payment is on its way (purchase_pending), for PENDING_SHOWN_FOR_MS.
 * 0.2.15: never from a checkout merely opened. A buyer who closed the Dodo
 * page unpaid presses a price again and the page opens again.
 */
describe("the checkout flow says when a payment is on its way (P4)", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const pendingDeps = (over: Partial<MockDeps> = {}) => {
        const seen: boolean[] = [];
        const d = deps({ ...over, onPendingChange: v => { seen.push(v); } });
        return { d, seen };
    };

    it("a checkout opened and closed unpaid is never pending: a price pressed again opens the page again", async () => {
        let linked = false;
        const { d, seen } = pendingDeps({
            status: vi.fn<Fns["status"]>(async () => linked ? { ok: true, purchase: { code: "LK-1", plan: "monthly" } } : { ok: true })
        });
        const flow = createCheckoutFlow(d);
        expect(await flow.start("monthly")).toBe(true);
        expect(flow.isPending()).toBe(false);
        expect(flow.isPolling()).toBe(true);
        await vi.advanceTimersByTimeAsync(3 * POLL_EVERY_MS);
        expect(flow.isPending()).toBe(false);
        expect(await flow.start("annual")).toBe(true);
        expect(d.openExternal).toHaveBeenCalledTimes(2);
        // The purchase still switches on from the poll.
        linked = true;
        await vi.advanceTimersByTimeAsync(POLL_EVERY_MS);
        expect(d.onPurchase).toHaveBeenCalledWith({ code: "LK-1", plan: "monthly" });
        expect(flow.isPolling()).toBe(false);
        expect(seen).toEqual([]);
    });

    it("purchase_pending says so, and stops after PENDING_SHOWN_FOR_MS while the poll goes on", async () => {
        const { d, seen } = pendingDeps({
            createCheckout: vi.fn<Fns["createCheckout"]>(async () => ({ ok: false, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 }))
        });
        const flow = createCheckoutFlow(d);
        expect(await flow.start("monthly")).toBe("purchase_pending");
        await vi.advanceTimersByTimeAsync(PENDING_SHOWN_FOR_MS - 1);
        expect(flow.isPending()).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        expect(flow.isPending()).toBe(false);
        expect(seen).toEqual([true, false]);
        expect(flow.isPolling()).toBe(true);
        flow.stop();
    });

    it("the relay's purchase_pending says so again, even late in the slow poll", async () => {
        let refuse = false;
        const { d } = pendingDeps({
            createCheckout: vi.fn<Fns["createCheckout"]>(async () => refuse
                ? { ok: false, error: "relay checkout: HTTP 409 purchase_pending", errorCode: "purchase_pending", status: 409 }
                : { ok: true, url: SESSION_URL })
        });
        const flow = createCheckoutFlow(d);
        await flow.start("monthly");
        await vi.advanceTimersByTimeAsync(2 * PENDING_SHOWN_FOR_MS);
        expect(flow.isPending()).toBe(false);
        refuse = true;
        expect(await flow.start("monthly")).toBe("purchase_pending");
        expect(flow.isPending()).toBe(true);
        expect(d.openExternal).toHaveBeenCalledTimes(1);
        flow.stop();
        expect(flow.isPending()).toBe(false);
    });

    it("a refusal that opens nothing and waits for nothing is never pending", async () => {
        for (const errorCode of ["automatic_required", "already_owned"]) {
            const { d, seen } = pendingDeps({
                createCheckout: vi.fn<Fns["createCheckout"]>(async () => ({ ok: false, error: `relay checkout: HTTP 409 ${errorCode}`, errorCode, status: 409 }))
            });
            const flow = createCheckoutFlow(d);
            expect(await flow.start("annual")).toBe(errorCode);
            expect(flow.isPending()).toBe(false);
            expect(seen).toEqual([]);
        }
        const { d, seen } = pendingDeps({
            createCheckout: vi.fn<Fns["createCheckout"]>(async () => ({ ok: false, error: "relay checkout: HTTP 503", status: 503 }))
        });
        expect(await createCheckoutFlow(d).start("monthly")).toBe("unavailable");
        expect(seen).toEqual([]);
    });
});

describe("the static link names the account (0.2.8 decisions 2 and 3, cases 1 and 23)", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    // The static link carries only the install hash. On an install not linked
    // to the signed-in account (the installer's id every local account shares,
    // or a link state not known yet) the purchase would reach whichever
    // account links that id later, not the one the confirm named.
    const unreachable: [string, CheckoutDeps["createCheckout"]][] = [
        ["the relay cannot be reached", async () => ({ ok: false, error: "fetch failed" })],
        ["the relay call throws", async () => { throw new Error("IPC gone"); }],
        ["the relay call times out (10 s)", async () => { await new Promise(r => setTimeout(r, 10_000)); return { ok: false, error: "relay checkout: timed out" }; }]
    ];

    for (const [why, createCheckout] of unreachable) {
        it(`Buy on an install not known to be linked: never the static link when ${why}; "unreachable", nothing pending, no poll`, async () => {
            const pending = vi.fn();
            const d = { ...deps({ createCheckout: vi.fn(createCheckout), staticLinkAllowed: vi.fn(() => false) }), onPendingChange: pending };
            const flow = createCheckoutFlow(d);
            const started = flow.start("automatic");
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await started).toBe("unreachable");
            expect(d.openExternal).not.toHaveBeenCalled();
            expect(flow.isPolling()).toBe(false);
            expect(flow.isPending()).toBe(false);
            expect(pending).not.toHaveBeenCalledWith(true);
        });

        it(`Pay on another device on an install not known to be linked: no static link and no QR when ${why}`, async () => {
            const d = deps({ createCheckout: vi.fn(createCheckout), staticLinkAllowed: vi.fn(() => false) });
            const flow = createCheckoutFlow(d);
            const started = flow.startElsewhere("annual");
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await started).toBe("unreachable");
            expect(flow.isPolling()).toBe(false);
        });
    }

    it("in a browser, the tab reserved at the click is closed, never sent to the static link", async () => {
        const t = { go: vi.fn<(url: string) => void>(), close: vi.fn<() => void>() };
        const d = { ...deps({ createCheckout: vi.fn(async () => ({ ok: false as const, error: "fetch failed" })), staticLinkAllowed: vi.fn(() => false) }), reserveWindow: () => t };
        expect(await createCheckoutFlow(d).start("monthly")).toBe("unreachable");
        expect(t.go).not.toHaveBeenCalled();
        expect(t.close).toHaveBeenCalledTimes(1);
    });

    it("is asked at the moment the relay fails, not when the flow was made (the link state can change between)", async () => {
        let linked = false;
        const d = deps({ createCheckout: vi.fn(async () => ({ ok: false as const, error: "fetch failed" })), staticLinkAllowed: vi.fn(() => linked) });
        const flow = createCheckoutFlow(d);
        expect(await flow.start("monthly")).toBe("unreachable");
        linked = true;
        expect(await flow.start("monthly")).toBe(true);
        expect(d.openExternal).toHaveBeenCalledWith(staticCheckoutUrl("monthly", HASH));
    });

    it("a relay that answers is never second-guessed: its checkout opens whatever the stored link state", async () => {
        const d = deps({ staticLinkAllowed: vi.fn(() => false) });
        expect(await createCheckoutFlow(d).start("monthly")).toBe(true);
        expect(d.openExternal).toHaveBeenCalledWith(SESSION_URL);
    });

    it("a check that throws counts as not linked: never the static link", async () => {
        const d = deps({ createCheckout: vi.fn(async () => ({ ok: false as const, error: "fetch failed" })), staticLinkAllowed: vi.fn(() => { throw new Error("store"); }) });
        expect(await createCheckoutFlow(d).start("automatic")).toBe("unreachable");
        expect(d.openExternal).not.toHaveBeenCalled();
    });
});

describe("in a browser, the checkout tab is opened at the click", () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    function tab() {
        return { go: vi.fn<(url: string) => void>(), close: vi.fn<() => void>() };
    }

    it("reserves the tab before anything is awaited, and sends it to the static link after a slow relay", async () => {
        const t = tab();
        const order: string[] = [];
        const pending = vi.fn();
        const d = {
            ...deps({
                bearer: vi.fn(async () => { order.push("bearer"); return BEARER; }),
                // The relay call times out (10 s): unreachable, no status.
                createCheckout: vi.fn(async () => {
                    await new Promise(r => setTimeout(r, 10_000));
                    return { ok: false as const, error: "timeout" };
                })
            }),
            reserveWindow: vi.fn(() => { order.push("reserve"); return t; }),
            onPendingChange: pending
        };
        const started = createCheckoutFlow(d).start("automatic");
        // Synchronously, inside the click, before the relay is asked.
        expect(order[0]).toBe("reserve");
        expect(d.createCheckout).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await started).toBe(true);
        expect(t.go).toHaveBeenCalledWith(staticCheckoutUrl("automatic", HASH));
        expect(d.openExternal).not.toHaveBeenCalled();
        expect(t.close).not.toHaveBeenCalled();
        // Opened, not paid: nothing is "on its way" (0.2.15).
        expect(pending).not.toHaveBeenCalledWith(true);
    });

    it("a blocked tab asks nothing, opens nothing and is never 'Payment being confirmed'", async () => {
        const pending = vi.fn();
        const d = { ...deps(), reserveWindow: vi.fn(() => null), onPendingChange: pending };
        const flow = createCheckoutFlow(d);
        expect(await flow.start("automatic")).toBe("blocked");
        expect(d.createCheckout).not.toHaveBeenCalled();
        expect(d.openExternal).not.toHaveBeenCalled();
        expect(pending).not.toHaveBeenCalled();
        expect(flow.isPending()).toBe(false);
        expect(flow.isPolling()).toBe(false);
    });

    it("closes the reserved tab when nothing opens: a refusal, buying unavailable, or a newer start", async () => {
        for (const res of [
            { ok: false as const, error: "HTTP 403", errorCode: "not_linked", status: 403 },
            { ok: false as const, error: "HTTP 503", status: 503 }
        ]) {
            const t = tab();
            const d = { ...deps({ createCheckout: vi.fn(async () => res) }), reserveWindow: () => t };
            expect(await createCheckoutFlow(d).start("automatic")).not.toBe(true);
            expect(t.close).toHaveBeenCalledTimes(1);
            expect(t.go).not.toHaveBeenCalled();
        }
        const first = tab(), second = tab();
        const tabs = [first, second];
        const d = { ...deps(), reserveWindow: () => tabs.shift()! };
        const flow = createCheckoutFlow(d);
        const a = flow.start("automatic");
        const b = flow.start("monthly");
        expect(await a).toBe(false);
        expect(await b).toBe(true);
        expect(first.close).toHaveBeenCalled();
        expect(second.go).toHaveBeenCalledWith(SESSION_URL);
    });

    it("on the desktop (no reservation) the address goes to openExternal, as before", async () => {
        const d = { ...deps(), reserveWindow: () => undefined };
        expect(await createCheckoutFlow(d).start("monthly")).toBe(true);
        expect(d.openExternal).toHaveBeenCalledWith(SESSION_URL);
    });

    it("reserveTab opens a blank tab without an opener, and null when the browser blocks it", () => {
        const win: any = { opener: {}, location: { href: "about:blank" }, close: vi.fn() };
        const open = vi.fn(() => win);
        const t = reserveTab(open)!;
        expect(open).toHaveBeenCalledWith("about:blank", "_blank");
        expect(win.opener).toBeNull();
        t.go(SESSION_URL);
        expect(win.location.href).toBe(SESSION_URL);
        t.close();
        expect(win.close).toHaveBeenCalled();
        expect(reserveTab(() => null)).toBeNull();
        expect(reserveTab(undefined)).toBeNull();
        expect(reserveTab(() => { throw new Error("blocked"); })).toBeNull();
    });
});
