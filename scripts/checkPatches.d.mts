/** Types for checkPatches.mjs, so the installer's tests typecheck against it. */

export interface PatchRow {
    plugin: string;
    find: string;
    modules: number;
    all: boolean;
    match: string;
    count: number;
    ok: boolean;
    /** The replacement did its job, noWarn ignored (the Canary rule). */
    applies: boolean;
    why: string;
}

/** A row of checkPlugins: a patch row, or one row for a oneOf group. */
export interface CheckedRow extends PatchRow {
    active: boolean;
    predicate: boolean;
    features: string[];
    oneOf?: string;
    members?: string[];
    /** A GONE_SPOTS patch whose code Discord removed, proven covered on this build. */
    gone?: boolean;
}

/** A Subline patch whose code Discord removed on newer builds (see checkPatches.mjs). */
export interface GoneSpot {
    plugin: string;
    find: string;
    why: string;
    /** Literal text of the one module that replaced the patched code. */
    module: string;
    /** The prop every text site in that module must hand to the covering module's component. */
    prop: string;
    /** The find of the Subline patch that translates the text there now. */
    coveredBy: string;
}
export const GONE_SPOTS: readonly GoneSpot[];
export function goneSpotCovered(spot: GoneSpot, modules: Map<string, string>, coveringRows: PatchRow[]): { ok: boolean; why: string; };

export interface PatchLike {
    plugin: string;
    find: string | RegExp;
    all?: boolean;
    noWarn?: boolean;
    oneOf?: string;
    features?: string[];
    replacement:
        | { match: string | RegExp; replace: unknown; noWarn?: boolean; expect?: number; }
        | Array<{ match: string | RegExp; replace: unknown; noWarn?: boolean; expect?: number; }>;
}

export function canonicalize(match: string | RegExp, hashKey: (key: string) => string): string | RegExp;
export function checkPatch(
    patch: PatchLike,
    modules: Map<string, string>,
    options?: { hashKey?: (key: string) => string; pluginPath?: string; }
): PatchRow[];
export function lazyChunkFiles(runtimeSource: string): string[];
export function modulesFromChunk(source: string): Map<string, string>;
export function modulesFromRuntime(source: string, ts: unknown): Map<string, string>;
export function fetchBundle(dir: string, log?: (message: string) => void, origin?: string): Promise<{ files: string[]; runtime: string; }>;
export const CHANNEL_ORIGINS: { stable: string; ptb: string; canary: string; };
export function originFor(channel: string): string | null;
export function loadModules(dir: string, files: string[], runtime: string, ts: unknown): Map<string, string>;
export function keptPluginEntries(vencordDir: string, keptDirs: string[]): string[];
export function activePlugins(plugins: Array<Record<string, any> & { name: string; }>): Set<string>;
export function runtimeHashMessageKey(key: string, h64: (key: string, seed: number) => bigint): string;
export function checkOneOf(
    members: PatchLike[],
    modules: Map<string, string>,
    options?: { hashKey?: (key: string) => string; pluginPath?: string; }
): PatchRow & { oneOf: string; members: string[]; features: string[]; };
export function checkPlugins(
    plugins: Array<{ name: string; patches?: Array<Omit<PatchLike, "plugin"> & { predicate?: unknown; }>; }>,
    active: Set<string>,
    modules: Map<string, string>,
    options?: { hashKey?: (key: string) => string; trace?: ((name: string) => void) | null; }
): { rows: CheckedRow[]; failed: CheckedRow[]; };
export function buildFromHtml(html: string): number | null;

export function findHits(find: string | RegExp, code: string): boolean;
export function countMatches(match: string | RegExp, code: string): number;
export function applyReplacement(code: string, match: string | RegExp, replace: string | ((...a: any[]) => string)): string;
/** The plugins a built Vencord checkout ships, which Vencord starts, and its intl hash. */
export function loadShipped(vencordDir: string): Promise<{ plugins: any[]; active: Set<string>; hashKey: (key: string) => string }>;
/** One bundle file, 3 tries, each with a deadline (the request and the body). */
export const DOWNLOAD_TIMEOUT_MS: number;
export function download(url: string, dest: string, timeoutMs?: number): Promise<void>;
