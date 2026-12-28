---
schema_version: skill.v1
name: SKILL_MAP
skill_type: skill-map
applies_to:
  layers:
    - L1
  drive_models:
    - Forward
---

# SKILL_MAP

Catalog index for `product/parts/skills/`. This is an index, not a skill body — read an
individual pack only when its trigger is active. Do not load every pack at once;
each costs context.

Deliberately outside this index: `product/parts/skills/review-checklist.yaml` is a gate
checklist **data asset** (single-runtime judgment-gate review evidence SSoT),
not a workflow skill body. It is excluded from skill scoring/injection by
`shouldScoreSkillAsset` (src/skill-scoring/scoring.ts, PLAN-L7-277 N-1) and is
intentionally not listed in the trigger table below (PLAN-REVERSE-280 item 3).

## How recommendation works

`ut-tdd skill suggest --text "..." --buckets` classifies the task description
and ranks packs using each pack's `applies_to.layers` /
`applies_to.drive_models` frontmatter. Load only the top-scoring
packs for the current task.

## Discovery protocol (session start / task arrival)

1. `ut-tdd status` — current runtime mode. Read the Issue and design to identify the task and layer.
2. `ut-tdd skill suggest --text "..." --buckets` — ranked packs for the task description.
3. Read the top-scoring pack(s) before starting work.
4. In Discovery S0 or at cold start, pick from the trigger table.
5. Skip packs that do not match the current layer/drive — they only cost context.

## Trigger table

| Task / signal | Pack |
|---|---|
| Design doc / ADR authoring, freeze readability | documentation-and-adrs |
| Architecture / data / sequence diagrams | design-doc |
| API endpoint design / contract / IA boundary | api, api-contract, api-and-interface-design |
| DB schema / migration / projection | db, data-migration |
| Dependency / impact analysis | dependency-map |
| Sizing, two-stage (W-model) design | system-design-sizing |
| Tech evaluation → ADR | tech-selection, research |
| TDD implementation (Red-first) | test-driven-development, incremental-implementation |
| Test strategy / levels / fixtures | testing, spec-driven-development |
| Code review at trace-freeze / accept | code-review, code-review-and-quality |
| Adversarial / judgement-gate review | adversarial-review, verification |
| Security / threat / hardening | security, threat-model, security-and-hardening |
| Refactor (behaviour-invariant) | refactoring |
| Debugging / error fix / recovery | debugging-and-error-recovery, error-fix |
| Reverse R0–R4 / RGC | reverse-analysis, reverse-r0 … reverse-r4, reverse-rgc |
| Issue decomposition / WBS / schedule steps | planning-and-task-breakdown, gate-planning |
| Program / portfolio view, milestones | project-management |
| Estimation / effort | estimation |
| Discovery / PoC | poc |
| Tech-debt ledger | debt-register |
| Subagent / team design | agent-design |
| Cost-aware delegation | agent-cost-design |
| LLM call / RAG / agent routing in a feature | llm-agent-routing |
| Context injection / budget | context-engineering |
| Handover / session continuity | context-memory, requirements-handover |
| CI gate design / deploy / rollback | ci-gate-design, ci-deploy-and-rollback |
| Telemetry / harness.db observability | harness-observability |
| Incident / runbook | incident-runbook |
| Deprecation / cutover | deprecation-cutover |
| Browser / screen (L11) verification | browser-testing-and-screen-verification |
| Git / Conventional Commits / CI | git |
| PR を出す直前の自己検査 (merge 条件 / blocker / 偽の Red / 旧記述の残り。#1037 までの一時規律) | pr-preflight |
| Doc maintenance (README / runbook prose) | documentation |
| Before writing any code (delete/absorb/reuse/config first) | code-minimalism |
| Test-case ideation quality / oracle / when to stop testing | test-breakage-thinking |
| Screen state-matrix / visual-regression triage / a11y judgement | visual-state-verification |
| Which design docs to write, at what granularity (tailoring) | design-tailoring-and-granularity |
| Requirement elicitation via screen prototypes (pre-freeze) | screen-driven-requirements |
| Contract headroom / envelope versioning judgement | contract-envelope-design |
| Where to start a slice (domain/prototype/contract-first) | vmodel-drive-direction |
| Design principles (pillars), VO/domain/class norms | design-principles-pillars |
| Stage: charter / demands / requirements freeze | vmodel-stage-upstream |
| Stage: basic design (decomposition, domain, infra outline) | vmodel-stage-architecture |
| Stage: detailed design + shift-left test design | vmodel-stage-detailed-design |
| Stage: implementation / TDD closure / unit test | vmodel-stage-implementation-unit |
| Stage: integration → system → acceptance → operational test | vmodel-stage-integration-acceptance-ops |
| Writing `docs/*.yaml` in the vmodel-docgen source format (ID naming, trace declarations) | vmodel-authoring |
| Running the vmodel-docgen tool's own generate/gate/build workflow (reference only, not this harness's workflow) | vmodel-workflow |
| Product pattern presets (scale × platform adoption/granularity) | product-profile-tailoring |
| Data design docs (DB / schema / mapping / dictionary / IO) | design-family-data |
| Security & privacy design docs | design-family-security-privacy |
| Ops / reliability / DR / incident design docs | design-family-operations-reliability |
| Performance / KPI / logging / cost design docs | design-family-performance-observability |
| Web frontend design docs (responsive / CWV / i18n-a11y) | design-family-web-frontend |
| Mobile & desktop client design docs | design-family-mobile-desktop |
| CLI / API governance / webhook / event design docs | design-family-cli-api-platform |
| AI agent / AI-output verification / model governance docs | design-family-ai-agent |
| SaaS business docs (billing / tenant / SLA / compliance) | design-family-saas-business |

## Ported vmodel zip skills (PLAN-L7-676 PR-T3)

`Vモデル設計ドキュメント_checked.zip` (Apache-2.0) contributed 7 skills, 5 role
guides, and 5 review-record examples (docs/plans/PLAN-L7-676-release-consumer-dev-start.md
§3.5.1). `vmodel-authoring` and `vmodel-workflow` did not overlap with any
existing pack and were ported in full (see trigger table above). The other 5
zip skills overlapped in judgement content with an existing English pack, so
each was ported as a **thin bridge** (Japanese section-heading index only,
judgement content lives in the linked pack) rather than a second full copy:

| zip skill (bridge file) | judgement lives in |
|---|---|
| vmodel-code-minimalism | code-minimalism |
| vmodel-design-judgement | design-tailoring-and-granularity |
| vmodel-substance-review | adversarial-review |
| vmodel-test-thinking | test-breakage-thinking |
| vmodel-visual-review | visual-state-verification |

The 5 role guides (`vmodel-role-{architecture,coding,design,marketing,test}`)
are `skill_type: reference-example`, not workflow/judgement packs: each is a
worked example of an `agentdocs`-generated, role-scoped implementation digest
for the zip's sample "TeamFlow" product. Read one when you need to see what a
complete role-scoped context digest looks like, not for TeamFlow-specific
facts. The 5 review-record examples (`RV-001`..`RV-005`) live under
`product/parts/templates/review-examples/` (not `product/parts/skills/`, not scored) as worked
examples of the [[adversarial-review]] attacker/defender packet format.

## Domain / project skills (indexed by category + metadata)

Most packs above are **workflow skills**: bound to a V-model layer and/or drive model,
scored by `applies_to.layers` / `applies_to.drive_models`. A second class is indexed by
`category` + metadata instead of layer/drive (skill-index.md §1):

- **domain** — transferable discipline knowledge pulled by situation, not by layer/drive
  (e.g. `technical-writing`: writing/clarity). Tagged `category: domain` + `domain_tags`.
- **project** — case/industry conventions. Tagged `category: project` + `industry`. These are
  **not shipped here**; a consuming project authors them in its own skills root (ADR-005).

Scaffold a new pack with `ut-tdd skill new --name <slug> --category <workflow|domain|project> ...`;
the generator self-lints that the result is indexable-by-something before writing.

| Task / signal | Pack |
|---|---|
| Writing quality / clarity / prose editing (any layer) | technical-writing (domain) |

## Core operating rules (apply to every pack)

- Surface assumptions before non-trivial work. Resolve inconsistencies among the Issue, design, and code before continuing.
- Verify, do not assume completion: `ut-tdd doctor` exits 0, `ut-tdd review
  --uncommitted` has no blocking findings, tests are green.
- Keep changes within the scope of the Issue and frozen design.
- Record handover/evidence in `.ut-tdd/handover/` or `.ut-tdd/audit/` when a task
  crosses a session or runtime boundary.

Packs not listed here are not registered in the catalog and will not be scored.
Update the individual pack files; the scored registry is maintained by
`ut-tdd skill suggest`.
