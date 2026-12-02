<!-- UT-TDD:managed:start -->
# Claude Runtime Adapter

Claude Code sessions should route harness lifecycle work through `ut-tdd`.
Consumer-owned Claude instructions can be added outside this managed block.

- Session evidence: `ut-tdd status` and `ut-tdd handover`
- Health check: `ut-tdd doctor --profile consumer-setup-smoke` (troubleshooting: https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/blob/main/docs/reference/setup-guide.md)
- Toolchain check: `ut-tdd doctor --profile consumer-toolchain`
- Review separation: use another runtime/model family when feasible

## Claude subagent defaults

- Always pass an explicit `model` when spawning subagents; it must match the
  agent frontmatter family (opus / sonnet / haiku).
- Opus (`claude-opus-5-5`) = judgement and final review; Sonnet (`claude-sonnet-5-5`) =
  docs/design/structured review; Haiku (`claude-haiku-5-5`) = scouting and triage.
- Claude Opus / Sonnet reasoning effort defaults to `middle`; use `xhigh` only
  for high-judgement review or UI/UX work.
- Give the full task specification up front; report findings with file and
  command evidence before summaries.

## Guard hook timeouts

- A guard hook (agent-guard / work-guard) that times out blocks the tool call because the machine is overloaded; the timeout is not a guard verdict.
- Do not repeat the same tool call while the machine is overloaded. Each retry starts another Node process and adds load.
- Check the load first: if `node -e "1"` takes more than 1 second, wait for the load to drop or stop unrelated heavy processes, then retry once.
- If work-guard blocks a file that this session created after a recording hook timed out, confirm with `git status` and `git log` that the file is this session's own before asking the user for the foreign-edit override.

<!-- UT-TDD:managed:end -->
