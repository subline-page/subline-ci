/** Loose types for indexnow.mjs, so the installer's tests typecheck against it. */
export const INDEXNOW_KEY: string;
export const KEY_FILE: string;
export const SITE_HOST: string;
export const SITE: string;
export const ENDPOINT: string;
export function urlsFor(paths: string[]): string[];
export function payload(urls: string[]): any;
export function statusMeaning(status: number): any;
export function waitLive(urls: string[], deps?: any): Promise<any>;
export function ping(urls: string[], deps?: any): Promise<any>;
export function run(argv: string[], deps?: any): Promise<any>;
