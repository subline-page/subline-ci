/**
 * The chat summary on screen (chatSummary.ts holds the logic).
 *
 *  - The button: inside Discord's blue "N new messages" bar (white on the
 *    bar's blue, like Discord's own Mark As Read), or a badge ON ✦ in the
 *    message box when that bar does not carry it (white on Discord's brand
 *    colour, readable in every theme). The badge is absolutely placed: it
 *    adds no width to the message box. A SEEN summary reopens only from
 *    "✦ Summary" inside Discord's bar; one not seen yet (closed while it
 *    loaded) also shows one dot on ✦ while that bar is not there.
 *  - The panel (0.2.15 rework): it drops down INSIDE the chat, under the blue
 *    bar, in Discord's own colours (its CSS variables), with a thin Discord
 *    scrollbar. Its host is patched into the chat's messages wrapper, so it
 *    stays when Discord removes the bar. Without that host it opens above
 *    the message box (SummaryPopout, placed by index.tsx). Either way it
 *    stays in the top half of the chat, where a Jump never lands (Discord
 *    centres the message it jumps to: panelMaxHeight).
 *
 * Nothing here is ever posted to Discord; the panel is drawn on this
 * computer only.
 */
import { NavigationRouter, React } from "@webpack/common";

import { jumpPath, type PanelView, type PanelWhere, SUMMARY_COPY, type SummaryController, summaryCovers, type SummaryPlace } from "./chatSummary";

let controller: SummaryController | null = null;
let log: (why: string) => void = () => { };

/** index.tsx sets these at start() and clears them at stop(). */
export function setSummaryUi(next: { controller: SummaryController; log: (why: string) => void; } | null): void {
    controller = next?.controller ?? null;
    log = next?.log ?? (() => { });
}

const why = (e: unknown) => e instanceof Error ? `${e.name}: ${e.message}` : String(e);

/**
 * Discord's own colour variables, with the older names (and a dark value) as
 * fallbacks: Discord's build of 2026-12-03 defines --background-surface-higher,
 * --text-default, --text-strong, --text-muted, --text-link, --border-subtle and
 * --scrollbar-thin-*, and no longer defines --background-floating,
 * --text-normal or --header-primary.
 */
export const SUMMARY_CSS = `
.subline-sum-bar{display:inline-flex;align-items:center;flex:0 0 auto;align-self:center;height:22px;margin:0 8px;padding:0 10px;border:0;border-radius:4px;
background:rgba(255,255,255,.18);color:#fff;font:inherit;font-size:13px;font-weight:600;line-height:22px;white-space:nowrap;cursor:pointer;text-transform:none}
.subline-sum-bar:hover{background:rgba(255,255,255,.3)}
.subline-sum-chip{position:absolute;top:-7px;inset-inline-start:calc(100% - 7px);z-index:1;box-sizing:border-box;min-width:16px;height:16px;padding:0 4px;border-radius:8px;
background:var(--brand-500,#5865f2);color:#fff;font-family:inherit;font-size:11px;font-weight:700;line-height:16px;text-align:center;white-space:nowrap;cursor:pointer;
box-shadow:0 0 0 2px var(--channeltextarea-background,var(--background-base-lower,#1e1f22));-webkit-text-fill-color:#fff}
.subline-sum-chip:hover{filter:brightness(1.15)}
.subline-sum-chip:focus-visible{outline:2px solid var(--focus-primary,#00b0f4);outline-offset:1px}
.subline-sum-chip[data-kind="reopen"]{top:-3px;inset-inline-start:calc(100% - 4px);min-width:8px;width:8px;height:8px;padding:0;border-radius:4px}
.subline-sum-bar[data-busy="true"],.subline-sum-chip[data-busy="true"]{opacity:.75}
.subline-sum-panel{display:flex;flex-direction:column;box-sizing:border-box;border:1px solid var(--border-subtle,rgba(255,255,255,.08));border-radius:8px;
background:var(--background-surface-higher,var(--background-floating,#2b2d31));color:var(--text-default,var(--text-normal,#dbdee1));
box-shadow:var(--elevation-high,0 8px 16px rgba(0,0,0,.24));font-size:14px;line-height:1.375;text-align:start;cursor:default}
.subline-sum-top{position:absolute;inset-inline:var(--space-8,8px) var(--space-16,16px);top:40px;z-index:3;max-height:max(96px,calc(50% - 72px))}
.subline-sum-pop{width:min(480px,90vw);max-height:max(96px,min(45vh,calc(50vh - 120px)))}
.subline-sum-head{display:flex;align-items:flex-start;gap:8px;flex:0 0 auto;padding:10px 8px 6px 14px}
.subline-sum-headline{flex:1 1 auto;min-width:0;font-size:16px;font-weight:600;line-height:1.25;color:var(--text-strong,var(--header-primary,#f2f3f5));overflow-wrap:anywhere}
.subline-sum-x{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:24px;height:24px;padding:0;border:0;border-radius:4px;
background:transparent;color:var(--text-muted,#949ba4);font-size:16px;line-height:1;cursor:pointer}
.subline-sum-x:hover{background:var(--background-mod-normal,rgba(255,255,255,.06));color:var(--text-strong,var(--header-primary,#f2f3f5))}
.subline-sum-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:0 14px 12px;scrollbar-width:thin;
scrollbar-color:var(--scrollbar-thin-thumb,rgba(128,128,128,.4)) var(--scrollbar-thin-track,transparent)}
.subline-sum-body::-webkit-scrollbar{width:8px;height:8px}
.subline-sum-body::-webkit-scrollbar-track{background:var(--scrollbar-thin-track,transparent)}
.subline-sum-body::-webkit-scrollbar-thumb{background:var(--scrollbar-thin-thumb,rgba(128,128,128,.4));border-radius:4px;border:2px solid transparent;background-clip:padding-box}
.subline-sum-topic{display:flex;gap:8px;padding:5px 0}
.subline-sum-dot{flex:0 0 auto;color:var(--text-muted,#949ba4)}
.subline-sum-main{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.subline-sum-title{font-weight:600;color:var(--text-strong,var(--header-primary,#f2f3f5))}
.subline-sum-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:2px;font-size:12px;color:var(--text-muted,#949ba4)}
.subline-sum-jump{padding:0;border:0;background:none;color:var(--text-link,#00a8fc);font:inherit;font-size:12px;cursor:pointer}
.subline-sum-jump:hover{text-decoration:underline}
.subline-sum-state{padding:0 14px 12px;color:var(--text-muted,#949ba4)}
.subline-sum-covers{margin:0 0 4px;font-size:12px;color:var(--text-muted,#949ba4)}
.subline-sum-retry{margin-inline-start:8px;padding:0;border:0;background:none;color:var(--text-link,#00a8fc);font:inherit;cursor:pointer}
.subline-sum-retry:hover{text-decoration:underline}
`;

/** Redraw on every change of the summary (whichever controller runs). */
export function subscribeSummary(fn: () => void): () => void {
    return controller?.subscribe(fn) ?? (() => { });
}

/**
 * ✦ of `channelId` is on screen (its message box): the panel can open above
 * it, and the chat is not left. SparkButton calls it from an effect. Returns
 * the undo; never throws.
 */
export function mountSummarySpark(channelId: unknown): () => void {
    try {
        if (typeof channelId !== "string" || controller === null) return () => { };
        return controller.mount(channelId, "spark");
    } catch (e) {
        log(`the summary could not note ✦: ${why(e)}`);
        return () => { };
    }
}

/* ----------------------------------------------------- read by hand -- */

/** A message must stay on screen this long to count as seen (a frame of layout or a fling past it is not reading). */
export const SUMMARY_SIGHT_DWELL_MS = 600;

let sightObserver: IntersectionObserver | null = null;
const sightOf = new WeakMap<Element, { channelId: string; messageId: string; timer: ReturnType<typeof setTimeout> | null; }>();

/** One observer for every message's mark (chatSummary.ts rule 3), made on first use; null where there is none. */
function sightObserverNow(): IntersectionObserver | null {
    if (sightObserver !== null) return sightObserver;
    if (typeof IntersectionObserver !== "function") return null;
    sightObserver = new IntersectionObserver(entries => {
        for (const e of entries) {
            const s = sightOf.get(e.target);
            if (!s) continue;
            if (s.timer !== null) { clearTimeout(s.timer); s.timer = null; }
            if (!e.isIntersecting) continue;
            s.timer = setTimeout(() => {
                s.timer = null;
                try { controller?.sighted(s.channelId, s.messageId); } catch (err) { log(`the summary could not note a message on screen: ${why(err)}`); }
            }, SUMMARY_SIGHT_DWELL_MS);
        }
    });
    return sightObserver;
}

/**
 * RULE 3 (chatSummary.ts): an empty, zero-height mark under each message
 * (a message accessory). When it stays on screen SUMMARY_SIGHT_DWELL_MS, the
 * controller hears which message the reader saw. It decides: only the first
 * missed message (or the read point's, right above it) counts, and only in a
 * visit where the chat was away from its newest once (controller.leftBottom),
 * so a chat that opens with every missed message in view is not read by
 * itself. Takes no room, reads nothing of the
 * message but its id and channel.
 */
export function SummarySight({ message }: { message: { id?: unknown; channel_id?: unknown; } | null | undefined; }) {
    const channelId = message?.channel_id, messageId = message?.id;
    const ok = typeof channelId === "string" && typeof messageId === "string" && controller !== null;
    const ref = React.useRef<HTMLSpanElement | null>(null);
    React.useEffect(() => {
        const el = ref.current;
        if (!ok || el === null) return;
        let o: IntersectionObserver | null = null;
        try {
            o = sightObserverNow();
            if (o === null) return;
            sightOf.set(el, { channelId: channelId as string, messageId: messageId as string, timer: null });
            o.observe(el);
        } catch (e) {
            log(`the summary could not watch a message: ${why(e)}`);
            return;
        }
        return () => {
            try {
                const s = sightOf.get(el);
                if (s?.timer != null) clearTimeout(s.timer);
                sightOf.delete(el);
                o?.unobserve(el);
            } catch { /* gone with the message */ }
        };
    }, [ok, channelId, messageId]);
    return ok ? <span ref={ref} data-subline-sight="" aria-hidden="true" style={{ display: "block", height: 0, overflow: "hidden" }} /> : null;
}

/** Forget the shared observer (the plugin stopped). */
export function resetSummarySight(): void {
    try { sightObserver?.disconnect(); } catch { /* nothing to stop */ }
    sightObserver = null;
}

/** Whether the ✦ button carries the summary for this channel now (Discord's blue bar does not). Never throws. */
export function summaryChipShown(channelId: unknown): boolean {
    try {
        return controller?.view(channelId, "chatbutton") != null;
    } catch {
        return false;
    }
}

/** Whether the panel opens above the message box for this channel now (no host at the top of the chat). Never throws. */
export function summaryPopoutShown(channelId: unknown): boolean {
    try {
        return controller?.panelShown(channelId, "popout") === true;
    } catch {
        return false;
    }
}

function useRedraw(): void {
    const [, redraw] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => subscribeSummary(redraw), []);
}

/** Enter and Space: the keys a button answers. */
const isPressKey = (key: unknown) => key === "Enter" || key === " " || key === "Spacebar";

function SummaryButton({ channelId, place }: { channelId: string; place: SummaryPlace; }) {
    useRedraw();
    // Where it sits is on screen: the ✦ badge hides while the blue bar carries it.
    React.useEffect(() => controller?.mount(channelId, place), [channelId]);
    const c = controller;
    if (c === null) return null;
    const view = c.view(channelId, place);
    if (view === null) return null;
    const press = () => { void c.press(channelId); };
    // Discord's bar jumps to the first unread on a click, and ✦ has its own
    // action: neither gets this click or key.
    const stop = (e: { stopPropagation?(): void; }) => e?.stopPropagation?.();
    if (place === "bluebar") {
        return (
            <button
                type="button"
                className="subline-sum-bar"
                data-subline-summary={place}
                data-kind={view.kind}
                data-busy={view.kind === "busy" ? "true" : "false"}
                title={view.title}
                aria-label={view.title}
                onClick={e => { stop(e); press(); }}
            >
                <style>{SUMMARY_CSS}</style>
                {view.text}
            </button>
        );
    }
    // On ✦ it sits inside Vencord's chat bar button (a div with role=button):
    // a span, never a <button> in a button. Focusable on its own, with Enter
    // and Space, and none of its clicks or keys reach ✦.
    return (
        <span
            role="button"
            tabIndex={0}
            className="subline-sum-chip"
            data-subline-summary={place}
            data-kind={view.kind}
            data-busy={view.kind === "busy" ? "true" : "false"}
            title={view.title}
            aria-label={view.title}
            onClick={(e: { stopPropagation?(): void; }) => { stop(e); press(); }}
            onMouseDown={stop}
            onKeyDown={(e: { key?: string; preventDefault?(): void; stopPropagation?(): void; repeat?: boolean; }) => {
                if (!isPressKey(e?.key)) return;
                e.preventDefault?.();
                stop(e);
                if (!e.repeat) press();
            }}
            onKeyUp={(e: { key?: string; preventDefault?(): void; stopPropagation?(): void; }) => {
                if (!isPressKey(e?.key)) return;
                e.preventDefault?.();
                stop(e);
            }}
            onKeyPress={(e: { key?: string; preventDefault?(): void; stopPropagation?(): void; }) => {
                if (!isPressKey(e?.key)) return;
                e.preventDefault?.();
                stop(e);
            }}
        >
            <style>{SUMMARY_CSS}</style>
            {view.text}
        </span>
    );
}

/** Inside Discord's "N new messages since …" bar (the patch in surfaces/patches.ts). */
export function SummaryBlueBar({ channelId }: { channelId: string; }) {
    return <SummaryButton channelId={channelId} place="bluebar" />;
}

/** A badge on ✦ in the message box (a number, … while it loads, a dot for a summary not seen yet), while Discord's blue bar does not carry it. */
export function SummaryChip({ channelId }: { channelId: string; }) {
    return <SummaryButton channelId={channelId} place="chatbutton" />;
}

/** Go to the message where a topic started. Never throws. */
export function jumpTo(guildId: string | null, channelId: string, messageId: string): boolean {
    try {
        NavigationRouter.transitionTo(jumpPath(guildId, channelId, messageId));
        return true;
    } catch (e) {
        log(`the jump to a summary topic failed: ${why(e)}`);
        return false;
    }
}

/** The headline row and what is under it: loading, an error, or the topics. */
export function SummaryPanelContent({ channelId, view }: { channelId: string; view: PanelView; }) {
    const close = () => controller?.close(channelId);
    const headline = view.kind === "done" ? `✦ ${view.summary.gist}` : view.kind === "loading" ? SUMMARY_COPY.busy : SUMMARY_COPY.open;
    return (
        <>
            <style>{SUMMARY_CSS}</style>
            <div className="subline-sum-head">
                <div className="subline-sum-headline" dir="auto" title={SUMMARY_COPY.private}>{headline}</div>
                <button type="button" className="subline-sum-x" aria-label={SUMMARY_COPY.close} title={SUMMARY_COPY.close} onClick={close}>✕</button>
            </div>
            {view.kind === "loading" ? <div className="subline-sum-state" role="status">{SUMMARY_COPY.loading(view.count, view.more)}</div> : null}
            {view.kind === "error" ? (
                <div className="subline-sum-state" role="alert">
                    {view.text}
                    {view.retry ? <button type="button" className="subline-sum-retry" onClick={() => { void controller?.retry(channelId); }}>{SUMMARY_COPY.retry}</button> : null}
                </div>
            ) : null}
            {view.kind === "done" ? (
                <div className="subline-sum-body" data-subline-summary-body="">
                    {summaryCovers(view) !== null ? <div className="subline-sum-covers">{summaryCovers(view)}</div> : null}
                    {view.summary.topics.map((t, i) => (
                        <div key={i} className="subline-sum-topic">
                            <span className="subline-sum-dot" aria-hidden="true">•</span>
                            <div className="subline-sum-main" dir="auto">
                                <span className="subline-sum-title">{t.name}:</span> {t.text}
                                {t.people.length > 0 || t.start !== null ? (
                                    <div className="subline-sum-meta">
                                        {t.people.length > 0 ? <span>{t.people.join(", ")}</span> : null}
                                        {t.people.length > 0 && t.start !== null ? <span aria-hidden="true">·</span> : null}
                                        {t.start !== null ? (
                                            <button
                                                type="button"
                                                className="subline-sum-jump"
                                                // The panel stays open: the reader can jump to one topic, then the next.
                                                onClick={() => { jumpTo(view.guildId, channelId, t.start!); }}
                                            >
                                                {SUMMARY_COPY.jump}
                                            </button>
                                        ) : null}
                                    </div>
                                ) : null}
                            </div>
                        </div>
                    ))}
                </div>
            ) : null}
        </>
    );
}

/**
 * The panel's highest height at `top` px from the top of the chat. Discord
 * puts a message it jumps to in the middle of the chat (its message list's
 * scrollToMessage, "middle": the message's top at half the height minus half
 * its own height, plus 8 px). The panel ends 32 px above the middle, so a
 * message up to about 80 px high (a name line and two lines of text) lands
 * below it; a taller one may start under it. Never under 96 px (the headline
 * and a line), so a very short window still shows something to scroll.
 */
export function panelMaxHeight(top: number): string {
    const t = Number.isFinite(top) && top > 0 ? Math.round(top) : 0;
    return `max(96px, calc(50% - ${t + 32}px))`;
}

/** Space under Discord's blue bar (the element just before the host), or a small gap when there is none. */
export function topUnderBar(host: { previousElementSibling?: Element | null; } | null | undefined): number {
    const prev = host?.previousElementSibling as { offsetTop?: unknown; offsetHeight?: unknown; } | null | undefined;
    const top = typeof prev?.offsetTop === "number" ? prev.offsetTop : 0;
    const h = typeof prev?.offsetHeight === "number" ? prev.offsetHeight : 0;
    return h > 0 ? top + h + 6 : 8;
}

/**
 * The host at the top of the chat (patched into the chat's messages wrapper,
 * right after Discord's blue bar). Always mounted while the chat is on
 * screen, so the panel knows it can open here; draws only while it is open.
 */
export function SummaryPanelHost({ channelId }: { channelId: string; }) {
    useRedraw();
    React.useEffect(() => controller?.mountPanel(channelId), [channelId]);
    const box = React.useRef<HTMLDivElement | null>(null);
    // Under the blue bar while it is there, at the top once Discord removes it.
    React.useLayoutEffect(() => {
        try {
            const el = box.current;
            if (!el) return;
            const px = topUnderBar(el);
            const top = `${px}px`;
            if (el.style.top !== top) el.style.top = top;
            const max = panelMaxHeight(px);
            if (el.style.maxHeight !== max) el.style.maxHeight = max;
        } catch { /* stays at its CSS place */ }
    });
    const view = controller?.panel(channelId, "top") ?? null;
    if (view === null) return null;
    // Clicks inside never reach the chat around it.
    const stop = (e: { stopPropagation(): void; }) => e.stopPropagation();
    return (
        <div ref={box} className="subline-sum-panel subline-sum-top" data-subline-summary-panel="top" role="region" aria-label={SUMMARY_COPY.private} onMouseDown={stop} onClick={stop}>
            <SummaryPanelContent channelId={channelId} view={view} />
        </div>
    );
}

/** The panel above the message box (index.tsx places it like ✦'s own panel), when the chat has no host at the top. */
export function SummaryPopout({ channelId, where = "popout" }: { channelId: string; where?: PanelWhere; }) {
    useRedraw();
    const view = controller?.panel(channelId, where) ?? null;
    if (view === null) return null;
    return (
        <div className="subline-sum-panel subline-sum-pop" data-subline-summary-panel="popout" role="region" aria-label={SUMMARY_COPY.private}>
            <SummaryPanelContent channelId={channelId} view={view} />
        </div>
    );
}
