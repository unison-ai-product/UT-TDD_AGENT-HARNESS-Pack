import { git } from "../restructure/tree-hash-support.ts";
import { RESTRUCTURE_MOVE_PIN } from "./design-protection.ts";
import { createTreeHashVerifierCodemodPort } from "./design-protection-restructure-codemod.ts";
import { buildTrustedRestructureExpectedTree } from "./design-protection-restructure-expected-tree.ts";

/** Bind the verifier port to the approved gate pin at the composition root. */
export function trustedRestructureExpectedTree(input: { repoDir: string; trustedBase: string }) {
  if (!RESTRUCTURE_MOVE_PIN)
    return {
      ok: false as const,
      reasons: [
        { code: "restructure-input-missing", detail: "approved restructure pin is unavailable" },
      ],
    };
  const gitPort = { run: (args: readonly string[]) => git(input.repoDir, args) };
  return buildTrustedRestructureExpectedTree({
    git: gitPort,
    trustedBase: input.trustedBase,
    pin: RESTRUCTURE_MOVE_PIN,
    codemod: createTreeHashVerifierCodemodPort(gitPort),
  });
}
