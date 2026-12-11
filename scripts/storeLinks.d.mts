/** Types for storeLinks.mjs, so the installer's tests typecheck against it. */

export const STORE_URLS: Readonly<{ chrome: string; firefox: string }>;

export function withStoreLinks(html: string, urls?: { chrome: string; firefox: string }): string;
