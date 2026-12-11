/**
 * Stand-in for Vencord's `@api/ChatButtons`, aliased in vitest.config.ts.
 *
 * Only `ChatBarButton` (the button every chat-bar button renders, with its
 * tooltip and click) and the `ChatBarProps` type. It returns an inspectable
 * node, as the React stub does: its `tooltip` and `onClick` stay on the
 * node's props, and its children are the button's contents.
 */
export interface ChatBarProps {
    channel?: unknown;
    disabled?: boolean;
    type?: { analyticsName?: string; };
}

export function ChatBarButton(props: { tooltip: string; onClick: (e?: unknown) => void; children?: unknown; }) {
    const { children, ...rest } = props;
    return { type: "chat-bar-button", props: rest, children: Array.isArray(children) ? children : [children] };
}
