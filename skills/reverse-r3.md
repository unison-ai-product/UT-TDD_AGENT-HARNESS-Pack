---
schema_version: skill.v1
name: reverse-r3
skill_type: drive-reverse
applies_to:
  layers:
    - L1
    - L3
    - L4
  drive_models:
    - Reverse
    - Retrofit
    - Recovery
decision_points:
  - when: "A structural gap from R2 is already clearly covered by an existing Forward FR or ADR"
    choose: "Classify coverage as confirmed and wire the trace, while recording intent provenance separately"
    over: "Classifying it as gap and drafting a new Forward document"
    because: "confirmed describes Forward coverage; it does not prove who the feature serves or why it exists"
  - when: "A structural gap from R2 has no Forward artifact covering it at all"
    choose: "Classify the hypothesis as gap with a draft_routing destination"
    over: "Classifying it as confirmed on the assumption that coverage exists elsewhere"
    because: "gap explicitly signals that a new or updated Forward document is needed at the routing destination"
  - when: "Observed behavior contradicts an existing Forward artifact"
    choose: "Classify the coverage as conflict and name the specific gate (G1/G3/G4/G5) that needs re-evaluation"
    over: "Silently noting the discrepancy without naming a gate"
    because: "R4 needs the affected gate and evidence to carry the contradiction to the existing Forward gate process"
  - when: "R3 is about to advance to R4 but PO has not reviewed the intent hypotheses"
    choose: "Block the advance until the PO has reviewed all feature-unit hypotheses and the AI has recorded the explicit review in the existing Reverse Issue"
    over: "Advancing to R4 on the hypotheses alone"
    because: "Requirements v1.2 §1.8 makes PO participation mandatory for R3; a draft alone is not PO verification"
  - when: "Drafting the forward_routing candidate for a gap"
    choose: "Select the routing layer using the reverse.md §4 routing table"
    over: "Choosing a layer ad hoc based on where the gap seems to fit"
    because: "The routing table encodes the established L1/L3/L4/L5/gap-only mapping rules for consistency across Reverse cycles"
  - when: "Recording PO sign-off for the intent hypotheses"
    choose: "Have the AI record the PO's explicit review and any answers in the existing Reverse Issue and linked R3 evidence"
    over: "Asking the PO to maintain a separate record or treating silence as approval"
    because: "R3 keeps the required PO review without adding human record-keeping"
---

# reverse r3

R3: Intent Hypotheses -- form design-intent hypotheses for the externally
meaningful feature or business-capability units mapped in R2, plus gap
candidates that will feed R4 routing. PO verification of the entire R3 result
is mandatory before exiting R3 (FR-L1-14, reverse.md §2.2 and §5). Do not
create a feature row for every internal helper function.

All 5 reverse types pass through R3 (no skip).

## When to load this skill

- The Reverse Issue has reached R3.

## Inputs

- `R2-as-is-design.md` (and `R2-as-is-test-design.md` if tests exist).
- `R1-observed-contracts.yaml` (code, upgrade, fullback types).
- `R0-evidence-map.yaml` drift signals.
- Existing Forward artifacts at any layer (requirements, ADRs, design docs) for
  the subject scope -- compare against the as-is to identify divergence.

## Procedure

1. For each feature unit from R2, state the intended user/business actor
   (who) and expected business outcome (what for). Link evidence and classify
   the intent provenance separately from the coverage relationship:
   - `decision-backed`: cite an explicit PO/owner decision and its scope.
   - `historical-hypothesis`: an older document asserts intent but no decision
     source is traceable; keep it as a hypothesis.
   - `unknown`: no supporting intent evidence exists or evidence conflicts.
   Current behavior, implementation details, and test expectations are
   observations, not intent decisions.
2. Compare each feature unit with existing Forward FRs / ADRs and classify
   coverage. Keep coverage separate from intent provenance:
   - `confirmed`: an existing Forward artifact clearly covers the feature --
     wire the trace. This does not prove intent provenance on its own.
   - `gap`: no Forward artifact covers it -- needs a new or updated Forward
     document at the routing destination.
   - `conflict`: observed evidence contradicts an existing Forward artifact --
     record the contradiction and the gate that needs re-evaluation.
   Even when coverage is `confirmed`, send any feature unit whose intent source
   is `unknown` or `historical-hypothesis` to R4 for an explicit destination
   and layer impact assessment. A trace to an existing artifact does not
   resolve missing provenance.
3. For each `conflict`, identify the Forward gate that needs re-evaluation
   (G1/G3/G4/G5) and state the evidence and reason for R4.
4. Draft the `forward_routing` candidate for each coverage gap or conflict
   and each unresolved-intent feature unit (L1, L3, L4, L5, or gap-only). For
   unknown intent, use L1 to resolve the feature's purpose unless evidence
   supports a different destination. Use reverse.md §4 routing table as the
   decision guide.
5. Compile the complete feature-unit intent hypotheses and coverage gaps for
   one PO review. Ask only about unknowns, including historical hypotheses
   without a decision source, whose answer could change intent, requirements,
   or routing. Combine those questions with the review; if none qualify, still
   ask the PO to confirm the whole R3 result.
6. Write L1/L3 requirements only from decision-backed intent. A PO answer
   that explicitly decides an unknown can be linked as a decision source after
   the AI records its scope and wording in the existing Reverse Issue.

## PO verification (mandatory)

R3 cannot exit without PO review of the whole result. The review covers each
feature unit's `who` / `why`, provenance and evidence, the
`confirmed`/`gap`/`conflict` coverage classification, and draft routing. The
AI batches only decision-changing questions with this review and records the
explicit response in the existing Reverse Issue and linked evidence. A prior
decision is evidence for provenance, not a substitute for this R3 review.
Unanswered items remain `unknown`; silence is not approval. The PO does not
write the record.

## Output artifact: intent-hypotheses

Save `R3-intent-hypotheses.yaml` under the tracked
`docs/reverse/<issue-number>/` directory and link it from the Reverse Issue:

```yaml
hypotheses:
  - id: <H-NN>
    feature_unit: ""     # externally meaningful feature/capability, not a helper function
    who_for: ""           # user or business actor
    why: ""               # intended business outcome
    intent_source: <decision-backed|historical-hypothesis|unknown>
    intent_evidence: []   # decision record or prior-document references
    decision_reference: <issue/record or null>
    classification: <confirmed|gap|conflict>
    linked_forward_artifact: <design reference, FR ID, or null>
    conflict_gate: <G1|G3|G4|G5 or null>
    draft_routing: <L1|L3|L4|L5|gap-only>
    question_if_decision_changing: <text or null>
    intent_summary: ""
po_reviewed: false        # AI records explicit whole-R3 PO review
po_review_evidence: ""    # linked Issue response, recorded by AI
r3_notes: ""
```

## Gate to R4

Before advancing `workflow_phase` to `R4`, verify:

- [ ] Every feature unit mapped in R2 has an intent hypothesis and provenance; every structural gap has a coverage entry. Every `unknown` or `historical-hypothesis` intent is routed to R4 even when coverage is `confirmed`.
- [ ] `po_reviewed: true` and `po_review_evidence` is populated.
- [ ] Conflict entries name the specific Forward gate that needs re-evaluation.
- [ ] Each hypothesis has a `draft_routing` value from the valid enum
  (L1/L3/L4/L5/gap-only).
- [ ] The Reverse Issue links the AI-recorded explicit PO review; unanswered decision-changing questions remain unresolved.
- [ ] `ut-tdd doctor` exits 0.

Advancing R3 without PO verification is a blocking violation by operational rule.
The reviewer verifies `po_reviewed` and `po_review_evidence` at R3.
