/**
 * Stand-in for Vencord's `@webpack`, aliased in vitest.config.ts. Only
 * findStoreLazy, for the Discord stores @webpack/common does not export
 * (ChannelSectionStore: the thread side panel's channel). A test sets what
 * such a store answers with __stubStore.
 */
const stores = new Map<string, Record<string, unknown>>();

export function __stubStore(name: string, store: Record<string, unknown>): void {
    const s = stores.get(name);
    if (s) {
        for (const k of Object.keys(s)) delete s[k];
        Object.assign(s, store);
    } else stores.set(name, { ...store });
}

export function findStoreLazy(name: string): Record<string, unknown> {
    let s = stores.get(name);
    if (!s) { s = {}; stores.set(name, s); }
    return s;
}
