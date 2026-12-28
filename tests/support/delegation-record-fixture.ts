import { writeDelegationRecord } from "../../src/team/delegation-record.ts";
import { ensureTrackedProjectIdentity } from "./project-identity-fixture.ts";

/** author 委譲が残した record を 1 件置く (live-dispatch の author model の出どころ, #2522)。 */
export function seedAuthorDelegationRecord(
  root: string,
  input: { readonly provider: "codex" | "claude"; readonly model: string; readonly head: string },
): void {
  writeDelegationRecord({
    repoRoot: root,
    provider: input.provider,
    role: "implementer",
    model: input.model,
    reviewLane: false,
    headAtStart: input.head,
    headAtEnd: input.head,
    startedAt: "2026-12-14T00:00:00.000Z",
    completedAt: "2026-12-14T00:00:01.000Z",
    exitCode: 0,
  });
}

/** review live CLI の fixture 根。tracked identity を置き、codex と claude の author 委譲 record を head 'a' × 40 に置く。 */
export function prepareReviewFixtureRoot(root: string, identity: string): string {
  ensureTrackedProjectIdentity(root, identity);
  const head = "a".repeat(40);
  seedAuthorDelegationRecord(root, { provider: "codex", model: "gpt-6-luna", head });
  seedAuthorDelegationRecord(root, { provider: "claude", model: "claude-opus-5-5", head });
  return root;
}

export { withReviewHome } from "./review-home-fixture.ts";
