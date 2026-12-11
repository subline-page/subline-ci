/**
 * Stand-in for Vencord's `@components/ErrorBoundary`, aliased in
 * vitest.config.ts. The real one catches a render error in its children,
 * calls `onError({ error, errorInfo, props })` and renders `fallback` (or
 * nothing with `noop`). Here it is only a marker type: a test finds it in a
 * rendered tree and calls its `onError` prop as React would. A single child
 * comes back as itself (the stub createElement wraps children in arrays), so
 * a tree reads the same with or without a boundary in it.
 */
export default function ErrorBoundary(props: { children?: unknown; }): unknown {
    let c = props.children ?? null;
    while (Array.isArray(c) && c.length === 1) c = c[0];
    return c;
}
