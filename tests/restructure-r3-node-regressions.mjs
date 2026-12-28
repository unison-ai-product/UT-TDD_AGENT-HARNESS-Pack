import assert from "node:assert/strict";
import { candidatesForLine } from "../src/restructure/reference-candidates.ts";
import { validateResolutions } from "../src/restructure/reference-resolution.ts";

const move = {
  from: "docs/templates/prompts",
  to: "product/templates/prompts",
  kind: "dir",
};
const index = {
  moves: [move],
  files: new Set(["docs/templates/prompts/a.md"]),
  dirs: new Set(["docs/templates", "docs/templates/prompts"]),
};

for (const markdownLink of ["[a.md](a.md)", "prefix [a.md](a.md)"]) {
  const linkStart = markdownLink.indexOf("a.md", markdownLink.indexOf("](") + 2);
  const relativeHit = candidatesForLine(
    markdownLink,
    "docs/templates/prompts/index.md",
    index,
  ).find((candidate) => candidate.kind === "relative");
  assert.equal(relativeHit?.start, linkStart, "relative capture offset points to the destination path");
  assert.equal(markdownLink.slice(relativeHit.start, relativeHit.end), "a.md");
}

const sentence = "docs/templates/prompts.";
const pathHit = candidatesForLine(sentence, "README.md", index).find(
  (candidate) => candidate.kind === "path",
);
assert.equal(pathHit?.text, move.from, "terminal punctuation is outside the canonical path hit");
assert.equal(sentence.slice(pathHit.start, pathHit.end), move.from);
const rewrittenSentence =
  sentence.slice(0, pathHit.start) + move.to + sentence.slice(pathHit.end);
assert.equal(rewrittenSentence, "product/templates/prompts.", "rewrite retains terminal punctuation");

for (const value of [
  "docs/templates/prompts.md",
  "docs/templates/promptsz",
  "xdocs/templates/prompts",
  ["docs", "templates", "prompts.", "child"].join("/"),
]) {
  const candidates = candidatesForLine(value, "README.md", index);
  assert.equal(
    candidates.some((candidate) => candidate.kind === "path" && candidate.text === move.from),
    false,
    `must reject noncanonical path boundary: ${value}`,
  );
}

const failure = validateResolutions({
  moveTableSha256: "a".repeat(64),
  tables: [
    {
      path: "docs/governance/candidates/v4-roadmap/migration/issue2340-move-resolutions-r3.json",
      bytes: Buffer.from("not json", "utf8"),
    },
  ],
  hits: [],
  baseFileBlobs: new Map(),
  baseBlobs: new Map(),
});
assert.deepEqual(failure, { ok: false, reason: "resolution_malformed" });
assert.deepEqual(Object.keys(failure).sort(), ["ok", "reason"]);

process.stdout.write("PASS: capture offset, punctuation boundaries, and validation error projection\n");
