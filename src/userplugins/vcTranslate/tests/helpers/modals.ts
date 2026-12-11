import { expect, vi } from "vitest";

import ErrorBoundary from "../stubs/components-errorboundary";
import { openedModals, openedModalOptions } from "../stubs/webpack-common";

/**
 * Render a modal as Discord would. Every Subline window renders inside an
 * ErrorBoundary (linkPanels.tsx openGuardedModal): `el` is the window itself,
 * `guard` the boundary around it (null when there is none). The `onClose`
 * Discord hands a modal also runs its onCloseCallback, as Discord's does.
 */
export function renderModal(index: number) {
    const renderFn = openedModals[index]!;
    const onClose = vi.fn(() => openedModalOptions[index]?.onCloseCallback?.());
    const top = renderFn({ transitionState: 1, onClose });
    if (top?.type === ErrorBoundary) return { el: top.children[0], guard: top, onClose };
    return { el: top, guard: null as any, onClose };
}

/** Render the modal opened last. */
export function lastModalOpened() {
    return renderModal(openedModals.length - 1);
}

/** The account confirm (0.2.8) is the last window: "This plan will belong to @name". */
export function isAccountConfirm(el: any, name?: string): boolean {
    const title = String(el?.props?.title ?? "");
    return title.startsWith("This plan will belong to @") && (name === undefined || title === `This plan will belong to @${name}`);
}

/** Press "Yes, use @name" on the account confirm opened last. */
export function confirmAccount(name?: string): void {
    const { el } = lastModalOpened();
    expect(isAccountConfirm(el, name), `expected the account confirm, got "${el?.props?.title}"`).toBe(true);
    const yes = el.props.actions.find((a: any) => String(a.text).startsWith("Yes, use @"));
    yes.onClick();
}
