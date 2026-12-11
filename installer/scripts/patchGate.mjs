/**
 * The release gate on Discord's three channels (patch safety net, item 2).
 *
 * release.mjs runs scripts/checkPatches.mjs on Stable, PTB and Canary and
 * passes the exit codes here. Stable must pass: a Stable failure (1) or a
 * Stable check that could not run (2, or no exit code at all) blocks the
 * release, because users run Stable. PTB and Canary get Discord's changes
 * first: a failure there is a loud warning, never a block, because the
 * release still works for every Stable user today.
 *
 * Pure: no spawning, no printing. release.mjs prints each warning with
 * warningBox().
 */

const LABEL = { stable: "Stable", ptb: "PTB", canary: "Canary" };
export const BOX_WIDTH = 72;

/** @param {Array<{ channel: string, code: number | null }>} results */
export function patchGate(results) {
    const stable = results.find(r => r.channel === "stable");
    let block = false;
    let blockReason = "";
    if (!stable) {
        block = true;
        blockReason = "Stable: the patch check did not run. Stable must pass before a release.";
    } else if (stable.code === 1) {
        block = true;
        blockReason = "Stable: a Subline patch no longer applies to Discord's live code. Fix it before releasing (node scripts/checkPatches.mjs shows which).";
    } else if (stable.code !== 0) {
        block = true;
        blockReason = "Stable: the patch check could not run (network or build). Run it again: node scripts/checkPatches.mjs.";
    }
    const warnings = [];
    for (const channel of ["ptb", "canary"]) {
        const r = results.find(x => x.channel === channel);
        const label = LABEL[channel];
        if (!r || r.code === null || (r.code !== 0 && r.code !== 1)) {
            warnings.push(`${label}: the patch check could not run (network or build). Stable is fine, so this release may ship. Run it again: node scripts/checkPatches.mjs --channel ${channel}.`);
        } else if (r.code === 1) {
            warnings.push(`${label}: a Subline patch no longer applies. Stable is fine, so this release may ship. Fix it before Stable moves (docs/RELEASING.md, Fast fix).`);
        }
    }
    return { block, blockReason, warnings };
}

/** One warning inside a box of `!` lines, BOX_WIDTH columns wide. */
export function warningBox(text) {
    const inner = BOX_WIDTH - 4;
    const lines = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
        // A word longer than the box (a long path) is cut, never overflows.
        for (let w = word; w.length > 0; w = w.slice(inner)) {
            const piece = w.slice(0, inner);
            if (line === "") line = piece;
            else if (line.length + 1 + piece.length <= inner) line += ` ${piece}`;
            else { lines.push(line); line = piece; }
        }
    }
    if (line) lines.push(line);
    const bar = "!".repeat(BOX_WIDTH);
    const blank = `!${" ".repeat(BOX_WIDTH - 2)}!`;
    return [bar, blank, ...lines.map(l => `! ${l.padEnd(inner)} !`), blank, bar];
}
