import { writeFileSync } from "node:fs";
import { deriveHookGitFileExemptions } from "./hook-git-derived-exemptions.ts";
import { readHookGitEntries } from "./hook-git-entry-closure.ts";
import { hookGitReasonedExemptions } from "./hook-git-file-exemptions.ts";

// Regenerates dev/tests/fixtures/hook-git-derived-baseline.json (HGIT-007). Review the diff in the PR.
const root = process.cwd();
const derived = deriveHookGitFileExemptions(
  root,
  readHookGitEntries(root),
  undefined,
  hookGitReasonedExemptions,
);
const lines = Object.entries(derived.baseline).map(
  ([path, entry]) => `  ${JSON.stringify(path)}: ${JSON.stringify(entry)}`,
);
writeFileSync("dev/tests/fixtures/hook-git-derived-baseline.json", `{\n${lines.join(",\n")}\n}\n`);
