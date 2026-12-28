---
schema_version: skill.v1
name: reverse-r4
skill_type: drive-reverse
applies_to:
  layers:
    - L1
    - L3
    - L4
    - L5
  drive_models:
    - Reverse
    - Retrofit
    - Recovery
decision_points:
  - when: "R3 hypothesis shows the requirement itself is ambiguous, not just the design."
    choose: "route forward_routing to L1 or L3"
    over: "routing straight to L4"
    because: "reverse.md §4 routing table maps requirement ambiguity to L1/L3, not to design layers; misrouting hides the real gap at the wrong layer."
  - when: "Implementation (design artifact) exists at a layer but the paired test-design (③) is absent."
    choose: "record the layer in missing_pair_artifacts and block the routing destination's pair-freeze gate on it"
    over: "treating the layer as closed because code/design exists"
    because: "reverse.md §2.1 requires the test-design pair before G3/G4/G5 can be crossed; skipping this silently reintroduces an untested layer into Forward."
  - when: "A gap cannot be closed within the current Reverse cycle."
    choose: "record this gap's route and target Issue or backlog entry, with a reason for any remaining uncertainty"
    over: "leaving it unresolved in the gap-register"
    because: "every gap needs an explicit destination and layer-by-layer impact explanation; an unresolved layer stays visible as unknown"
  - when: "An R3 hypothesis is classified `conflict` (observed behaviour contradicts intended design)."
    choose: "record the relevant Forward gate and reason for re-evaluation in the existing gap register"
    over: "silently promoting to Forward without flagging the invalidated gate"
    because: "the existing Forward gate process must reassess the named gate; Reverse does not invent a gate command or claim automatic invalidation"
  - when: "A gap can route to a layer that already has an open Forward Issue."
    choose: "link the existing Issue as this gap's target when its scope matches; otherwise link the appropriate new Issue or backlog item"
    over: "creating an unlinked or duplicate destination"
    because: "the per-gap route needs an actionable destination without changing the promotion_strategy enum"
---

# reverse r4

R4: Gap Register and Forward Routing -- the final Reverse phase. Routes each
gap independently, records the affected layer's decision and reason, retains
the required cycle-level `forward_routing` and `promotion_strategy` values,
records `missing_pair_artifacts`, and hands the result to the Forward cycle
(FR-L1-14, reverse.md §2, §3 exit conditions, §4).

All 5 reverse types pass through R4 (no skip). The `upgrade` type does not use
RGC after R4.

## When to load this skill

- The Reverse Issue has reached R4.
- R3 intent-hypotheses are complete with PO sign-off.

## Inputs

- `R3-intent-hypotheses.yaml` (all hypotheses classified, PO-reviewed).
- `R2-as-is-design.md` and (if applicable) `R2-as-is-test-design.md`.
- `R1-observed-contracts.yaml` (code, upgrade, fullback types).
- Existing Forward Issue and gate state from `ut-tdd status` and `ut-tdd doctor`.

## Procedure

1. For each coverage gap or conflict and each feature unit whose intent source
   is `unknown` or `historical-hypothesis`, select its `forward_routing` from
   the existing five values:
   `L1`, `L3`, `L4`, `L5`, or `gap-only`. Keep the required cycle-level
   `forward_routing` as the existing single-valued field; do not use it to
   imply that all gaps have the same destination. Use the reverse.md §4 table:
   - Requirement itself is ambiguous -> `L1` or `L3`.
   - Design judgment missing -> `L4`.
   - Contract/API/DB definition missing -> `L5`.
   - No Forward path available -> `gap-only` (debt/readiness-defer).
   Keep an unresolved-intent item in R4 even if its coverage was `confirmed`;
   route unclear purpose to L1 so the destination can establish intent from a
   decision source.
2. Set the existing `promotion_strategy` to one of the four requirements v1.2
   §3.4 values: `reuse-as-is`, `reuse-with-hardening`, `redesign`, or
   `discard`. It describes how a PoC / validation result is used. It does not
   describe whether a Forward Issue is new, existing, or deferred.
3. For each gap, name its destination Issue or backlog entry and consider each
   related design layer. For each layer record one of: `updated`, `not
   impacted`, or `unknown for now`, with the reason and evidence reference.
   Keep `unknown for now` when the evidence does not decide the impact; do not
   convert it to `not impacted` for closure. L1 records purpose, L3 records
   conditions to satisfy, and L4 records the realization approach; do not fill
   each layer by rephrasing the same feature list. These are explanations
   within the existing gap register, not a new machine enum or separate record.
4. Record `missing_pair_artifacts` for any layer where a design artifact
   exists but test-design (③) is absent (reverse.md §2.1):
   - List the layer and the missing artifact type.
   - The routing destination must include a test-design Issue before the
     corresponding pair-freeze gate (G3/G4/G5) can be crossed.
5. For any `conflict` hypothesis from R3, name the Forward gate and reason
   that requires re-evaluation. Use the existing Forward gate process; do not
   claim an automated invalidation.
6. For any gap that cannot be closed now, retain its route, target Issue or
   backlog reference, and `unknown for now` layer reasons in the gap register.

## Output artifacts

Save `R4-gap-register.yaml` under the tracked
`docs/reverse/<issue-number>/` directory. Use the Reverse Issue number for
`<issue-number>` and link the artifact from that Issue.

**R4-gap-register.yaml**:
```yaml
forward_routing: <L1|L3|L4|L5|gap-only>
promotion_strategy: <reuse-as-is|reuse-with-hardening|redesign|discard>
missing_pair_artifacts:
  - layer: <L3|L4|L5|L6>
    absent_artifact: <test-design|design-doc>
    routing_gate: <G3|G4|G5>
gaps:
  # Include coverage gaps/conflicts and unresolved-intent items, even if coverage is confirmed.
  - hypothesis_id: <H-NN>
    forward_routing: <L1|L3|L4|L5|gap-only>
    target_issue_or_backlog: ""
    layer_decisions:
      - layer: <L1|L2|L3|L4|L5|L6>
        assessment: <updated|not impacted|unknown for now>
        reason: ""
        evidence_reference: <path or null>
invalidated_gates: []     # list gate IDs that need re-evaluation
r4_notes: ""
```

## Exit conditions (reverse.md §3)

Before closing R4 and merging to Forward, ALL of the following must hold:

- [ ] `forward_routing` is set to a valid 5-value enum entry.
- [ ] `promotion_strategy` uses one of the existing four requirements v1.2 §3.4 values.
- [ ] Every R3 coverage gap/conflict and every unresolved-intent item has its own routing and destination; each related layer has an assessment and reason, and unknown impact remains explicit.
- [ ] `missing_pair_artifacts` is complete: every layer with impl but no
  test-design is listed. If none, the field is an empty list (not omitted).
- [ ] Any `conflict` hypothesis has a named gate and reason for re-evaluation.
- [ ] Open gaps with no Forward path are routed to debt/readiness-defer with a
  linked Issue or backlog entry.
- [ ] `ut-tdd vmodel lint` exits 0 (no orphan artifacts from the reconstruction).
- [ ] `ut-tdd doctor` exits 0.

The Reverse cycle is closed only when all exit conditions are green. The routing
destination's Pair freeze gate (G1/G3/G4/G5) must then be passed before any
downstream L7 work begins on the subject scope.
