<!-- UT-TDD:managed:start -->
# UT-TDD Agent Harness Adapter

This project uses UT-TDD Agent Harness commands as the local orchestration surface.

- Status: `ut-tdd status`
- Setup doctor: `ut-tdd doctor --profile consumer-setup-smoke` (troubleshooting: https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/blob/main/docs/reference/setup-guide.md)
- Toolchain doctor: `ut-tdd doctor --profile consumer-toolchain`
- Full doctor: `ut-tdd doctor` (source/governance repositories only)
- Handover: `ut-tdd handover`
- Codex delegation: `ut-tdd codex --role <role> --task "..."`
- Claude delegation: `ut-tdd claude --role <role> --task "..."`
- Claude lane に宛てた共有 memory (返事・review 依頼・引き継ぎ) を書くときは、`node .ut-tdd/bin/ut-tdd.mjs memory add --notify-claude ...` を使う。動いている Claude セッションの受信箱へ知らせが届く。Claude lane に宛てない memory には付けない。途中経過 (検証中・待機中など) は `--notify-claude` で送らず、対象の Issue / PR のコメントに書く。どうしても送るときだけ `--notice-kind status` を付ける (Claude の Stop を止めない)。

## GPT / Codex runtime defaults

- Implementation lanes default to worker-class models (`luna`); lightweight parallel lanes use spark-class (`luna`) with no closing authority.
- Frontier judgement (`sol`) is gated: use it only for final review or high-risk decisions with explicit authorization.
- Codex worker reasoning effort defaults to `middle`; raise to `high` when shallow, then move up the model ladder, and `xhigh` is reserved for review or critical judgement.
- State the full task, intent, and constraints up front in one turn; avoid drip-fed instructions.

## Discipline

- Separate creation from judgement: review with a different runtime/model family than the author when feasible.
- No completion claim without tests or explicit verification evidence.
- Stage explicit files only; never rewrite or discard another runtime's commits.

Project-owned instructions outside this managed block remain consumer-owned.
<!-- UT-TDD:managed:end -->
