<!-- UT-TDD:managed:start -->
# UT-TDD Agent Harness Shared Context

Use repository-local UT-TDD commands for harness state and delegation.

- `ut-tdd status` reports the local runtime mode.
- `ut-tdd doctor --profile consumer-setup-smoke` runs consumer-safe setup and hook checks.
- `ut-tdd doctor --profile consumer-toolchain` runs consumer-safe toolchain checks.
- Claude Code 2.1.295 or newer is required because older versions can ignore guard hooks' `onFailure: "block"` setting.
- Full `ut-tdd doctor` is for source/governance repositories with governance/design/test-design artifacts.
- `ut-tdd handover` reads and writes cross-runtime handover state.
- `ut-tdd codex --role <role> --task "..."` delegates to Codex.
- `ut-tdd claude --role <role> --task "..."` delegates to Claude.

## Model routing defaults

Route work to the cheapest model class that can own the outcome; reserve frontier models for judgement. Every model defaults to middle effort; raise to high when shallow, then move to the stronger model.

| Model class | Default use | Effort |
|---|---|---|
| Claude Opus (`opus`) | final review, judgement gates, hardest design decisions | middle |
| Claude Sonnet (`sonnet`) | docs, design, UI/UX, structured review | middle (xhigh for UI/UX) |
| Claude Haiku (`haiku`) | scouting, triage, lightweight parallel checks | middle, small scoped tasks |
| GPT/Codex worker (`luna`) | test implementation lanes | middle |
| GPT/Codex spark (`luna`) | lightweight implementation lanes | middle |
| GPT frontier (`sol`) | gated top-tier review/consultation | middle |

- Give agents the full goal, constraints, and done-criteria in the first turn.
- Separate creation from judgement: prefer a different model family for review.
- No completion claim without tests or explicit verification evidence.

Do not put secrets, tokens, or machine-local absolute paths in adapter docs.
<!-- UT-TDD:managed:end -->
