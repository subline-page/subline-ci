/**
 * The code of a release script with its comments taken out, so a step that
 * was commented out (`// checkAddonZips(...)`, `# rm -rf "$PUB/buy"`) no
 * longer counts as there. Tests that check a script by its text read it
 * through these, never raw.
 * JavaScript: block comments, and line comments not part of a URL. Bash:
 * every line comment.
 */
export const jsCode = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'\\])\/\/[^\n]*/g, "$1");
export const shCode = (text: string) => text.split("\n").filter(line => !/^\s*#/.test(line)).map(line => line.replace(/\s+#\s[^\n]*$/, "")).join("\n");
