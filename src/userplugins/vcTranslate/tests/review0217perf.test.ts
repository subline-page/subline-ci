import { it } from "vitest";
import { summaryBody, type RawMessage } from "../chatSummary";
const id = (n: number) => String(1_000_000 + n);
const mk = (t: (i: number) => string): RawMessage[] => Array.from({ length: 400 }, (_, i) => ({ id: id(i), type: 0, content: t(i), author: { id: "u", username: "u" } }));
function time(label: string, msgs: RawMessage[]) {
  const t0 = performance.now(); const b = summaryBody(msgs, "en"); const ms = performance.now() - t0;
  console.log(label, { ms: Math.round(ms), count: b?.count, total: b?.total, bytes: b?.json.length });
}
it("plugin summaryBody cost", () => {
  time("ascii 400x4000", mk(() => "word ".repeat(800)));
  time("accented 400x4000 (slow path)", mk(() => "café ".repeat(800)));
  time("emoji 400x2000", mk(() => "😂".repeat(2000)));
  const fam = "\u{1F468}‍\u{1F469}‍\u{1F467}‍\u{1F466}";
  time("zwj 400x400 (drop loop)", mk(() => fam.repeat(400)));
  time("zalgo 400x(1 grapheme of 3000 marks)", mk(() => "a" + "́".repeat(3000)));
});
