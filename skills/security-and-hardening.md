---
schema_version: skill.v1
name: security-and-hardening
skill_type: verification
applies_to:
  layers:
    - L3
    - L5
    - L7
    - L8
    - L9
    - L10
    - L11
    - L12
  drive_models:
    - Forward
    - Add-feature
    - Reverse
    - Retrofit
    - Refactor
decision_points:
  - when: "An `npm audit` (or equivalent) finding reports a critical or high severity advisory on a new/updated dependency."
    choose: "block accept and document the accepted risk in `docs/design/L5/<subject>-dependency-risk.md` before proceeding"
    over: "suppressing or ignoring the advisory to keep the Issue moving"
    because: "the checklist requires zero critical/high advisories or an explicit documented risk-acceptance; an undocumented pass-through leaves an unreviewed supply-chain exposure in the codebase."
  - when: "A version pin in `package.json` uses `*` or `latest`."
    choose: "treat it as prohibited and require a pinned or `^x.y.z` range"
    over: "accepting it as a temporary convenience for a development-only dependency"
    because: "the anti-patterns section explicitly names floating ranges as a supply-chain risk even in development, not just production."
  - when: "This skill's checklist overlaps with `security.md` (e.g. an Issue touches both dependency hygiene and agent-guard escalation)."
    choose: "run both skills' checklists independently and satisfy both before accept"
    over: "treating either skill's pass as sufficient for the other"
    because: "the file states this skill is the systematic hardening sweep while `security.md` covers design-time escalation/agent-guard architecture — they are non-overlapping obligations, not alternatives."
  - when: "A Vitest fixture needs a credential-shaped string for a test case."
    choose: "use a `\"FAKE_KEY_FOR_TESTING\"` sentinel string"
    over: "using a realistic-looking key format that a scanner might miss or a human might mistake for real"
    because: "the secret scan (`src/lint/secret-scan.ts`) is tuned around sentinel strings; real-shaped fixture strings risk false secret leaks or false negatives depending on scanner behavior."
  - when: "secret-scan timing must be decided for a working session."
    choose: "rely on the `pre-push` hook (`scripts/git-hooks/pre-push`; requires `git config core.hooksPath scripts/git-hooks`, warn-only unless `UT_TDD_PRE_PUSH_SECRET_SCAN_MODE=fail-close`), which scans each pushed commit's changed files under `docs/`, `.ut-tdd/audit/`, `.ut-tdd/logs/`, `.ut-tdd/memory/` only"
    over: "running it only once at the end of a sprint"
    because: "the anti-patterns section identifies end-of-sprint-only scanning as a named failure mode that lets secrets accumulate undetected across many commits."
---

# security and hardening

Hardening pass procedure: dependency supply-chain hygiene, secret redaction
verification, Biome security-lint rules, and runtime surface reduction. Distinct
from `security.md` (which covers escalation boundaries and agent-guard design);
this skill covers the systematic hardening sweep applied at L7 and above before
an Issue crosses the accept gate.

## When to load this skill

- An Issue adds or upgrades a runtime dependency (`package.json` changes).
- A Retrofit or Refactor Issue must demonstrate the hardened surface is not
  expanded.
- The `pre-push` secret scan fails after a dependency change.
- A harness release (L12) requires a full hardening attestation.

## Hardening sweep checklist

Run in order before accept gate:

```
git push --dry-run        # pre-push hook scans pushed blobs under docs/ and .ut-tdd/{audit,logs,memory}/ only; src/ and product/parts/skills/ are NOT covered (guardrail is a decision ledger, not a scanner)
npm run lint              # Biome check: includes security-adjacent lint rules
npm run test              # Vitest: confirm no fixture file leaks credentials
ut-tdd doctor             # structural governance: no orphaned hook or agent path
```

### 1. Dependency supply-chain

For every new or updated entry in `package.json`:

- [ ] Confirm the package is from a known registry (npmjs.com). No `file:`,
      `git+ssh:`, or `http:` protocol references without PO approval.
- [ ] Run `npm audit` (or equivalent) and confirm zero critical or high severity
      advisories. If an advisory exists, document the accepted risk in
      `docs/design/L5/<subject>-dependency-risk.md` before accept.
- [ ] Confirm the version pin is not a floating range (`^x.y.z` is acceptable;
      `*` or `latest` is prohibited in production dependencies).

### 2. Secret and credential redaction

- [ ] The `pre-push` secret scan (`src/lint/secret-scan.ts`) passes — no API key patterns, no session tokens, no
      personal absolute paths in committed files.
- [ ] `.env*` files are listed in `.gitignore`; confirm no `.env` is tracked.
- [ ] Vitest fixtures do not contain real credential-like strings. Use
      `"FAKE_KEY_FOR_TESTING"` sentinel strings; the secret scan should recognize
      and skip them — if it does not, file an improvement entry.

### 3. Biome security-lint surface

- [ ] `npm run lint` exits 0 with no suppressions added beyond the pre-change
      count.
- [ ] Any new `// biome-ignore` line has an Issue-linked comment on the same line.
- [ ] `// @ts-ignore` and `// @ts-expect-error` lines are zero or justified by the linked Issue.

### 4. Runtime surface reduction

- [ ] No new global environment variables are introduced without updating
      `docs/design/` with the variable name, purpose, and expected value range.
      New harness-owned variables must use the `UT_TDD_` prefix.
- [ ] Hook entry points call only package-local `ut-tdd` commands. No personal
      absolute paths, no legacy tool names.
- [ ] No new network call in `src/` without an L5 design doc section describing
      the endpoint, authentication method, and failure behaviour.

### 5. Redaction audit for docs and audit artifacts

- [ ] All new files under `docs/`, `.ut-tdd/handover/`, and `.ut-tdd/audit/` are
      free of PII (names, email addresses, machine identifiers beyond repo-relative
      paths).
- [ ] No half-width kana, U+FFFD, or mojibake markers in new documentation files.
      Run a targeted readability scan before commit; the canonical detector is the doctor readability gate, which fails closed on half-width kana and U+FFFD replacement characters.

## Hardening attestation record

For Retrofit/Refactor Issues and L12 gates, write:

```
.ut-tdd/audit/<issue-number>-hardening.json
{
  "issue": "<GitHub Issue number>",
  "gate": "accept | L12",
  "dependency_audit": "pass | advisory-accepted:<reference>",
  "secret_scan": "pass | finding:<description>",
  "biome_clean": true | false,
  "surface_reduction": "no-expansion | expansion-justified:<reference>",
  "reviewer": "<agent-slug or intra_runtime_subagent>",
  "timestamp": "<ISO-8601>"
}
```

Link this file in the PR review evidence.

## Anti-patterns

- Checking for secrets only at the end of a sprint — the `pre-push` hook scans each pushed commit (within its
  scan scope: `docs/` and `.ut-tdd/{audit,logs,memory}/`), so do not defer pushes to the end of a sprint.
- Treating a floating dependency range as "safe for now" without an Issue to pin
  it — floating ranges are a supply-chain risk even in development.
- Conflating this skill with `security.md` — this skill is the *hardening sweep*
  (systematic, checklist-driven); `security.md` covers design-time escalation
  and agent-guard architecture. Both must be satisfied before accept.
