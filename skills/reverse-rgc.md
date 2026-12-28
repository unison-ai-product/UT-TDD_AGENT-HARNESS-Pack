---
schema_version: skill.v1
name: reverse-rgc
skill_type: drive-reverse
applies_to:
  layers:
    - L3
    - L4
    - L5
  drive_models:
    - Reverse
    - Recovery
decision_points:
  - when: "Reverse type is `upgrade`."
    choose: "skip RGC entirely and merge to Forward directly"
    over: "running the RGC checklist"
    because: "RGC applies to `code`, `design`, `normalization`, `fullback` only; `upgrade` is explicitly exempted, so forcing RGC on it would block a valid merge for no gain."
  - when: "`has_existing_tests=false` for the reconstructed scope."
    choose: "verify missing_pair_artifacts names every layer with a design artifact but no test-design, and treat those layers as blocked from L7"
    over: "verifying R2-as-is-test-design.md exists"
    because: "reverse.md §2.1: when no tests existed, there is nothing to reconstruct as-is test-design from — the correct gate is the missing-pair-artifact list feeding the routing destination's pair-freeze, not a document that cannot exist yet."
  - when: "Checking whether the routing destination's pair-freeze gate has already passed."
    choose: "treat that as out of scope for RGC and leave it to the Forward cycle"
    over: "blocking RGC closure until the destination pair-freeze gate is green"
    because: "the file's own 'What RGC does NOT check' section states RGC only confirms Reverse delivered the required inputs; conflating the two gates would make Reverse un-closeable while waiting on Forward-side work it does not control."
  - when: "An R4 gap-register lists an invalidated gate."
    choose: "confirm it is named in R4-gap-register.yaml's invalidated_gates list before allowing RGC to pass"
    over: "allowing RGC to pass on R4 completeness alone"
    because: "an invalidated gate not tracked here would let a stale Forward gate pass silently persist after Reverse closes."
  - when: "An open gap exists with no clear Forward path."
    choose: "require it be deferred to debt or a GitHub Issue before RGC passes"
    over: "letting RGC pass with the gap implicitly dropped"
    because: "the checklist states no open gap may be silently dropped; closing an Issue must not imply completeness that was never verified."
---

# reverse rgc

RGC: Reverse Gate Criteria -- the closure gate that confirms a Reverse cycle is
complete and its outputs satisfy the V-model obligations before the subject
scope re-enters Forward (FR-L1-14, reverse.md §3 exit conditions, §4 Forward
merge rules).

Artifact presence only locates the evidence; it does not prove Reverse is
complete. RGC reads the evidence to confirm that feature-level intent
provenance is recorded, including unknown and historical items, the whole R3
result received explicit PO review, and each R4 coverage gap, conflict, or
unresolved-intent item has its own destination and
reasoned layer impact. A Reverse cycle may close while upstream intent remains
unknown, but those feature units are not counted or described as recovered.
The existing Reverse Issue records the affected feature list, unresolved
reason, and destination Issue. Do not apply the same recovery method to other
scope until the PO has reviewed the whole R3 result.

The `upgrade` reverse type does not use RGC. All other types (`code`, `design`,
`normalization`, `fullback`) must pass RGC before the Reverse Issue can be
closed.

In a consumer repository, R0-R4 evidence is stored under the tracked
`docs/reverse/<issue-number>/` directory and linked from the Reverse Issue.

## When to load this skill

- R4 is complete and the `forward_routing` value is confirmed.
- The Reverse Issue is ready for closure.
- A handover is being written at the end of a Reverse cycle.

## RGC checklist (all items required)

### R-phase artifact completeness

- [ ] `R0-evidence-map.yaml` exists; `has_existing_tests` is set explicitly.
- [ ] `R1-observed-contracts.yaml` exists (code/upgrade/fullback types only;
  skip-check: absent for design/normalization is correct).
- [ ] `R2-as-is-design.md` exists; DAG is present and navigable.
- [ ] `R2-as-is-test-design.md` exists IF `has_existing_tests=true`.
- [ ] `R3-intent-hypotheses.yaml` exists; `po_reviewed: true` is set.
- [ ] `R4-gap-register.yaml` records the existing `forward_routing` and
  `promotion_strategy` values, each coverage gap/conflict and unresolved-intent item's
  destination, and a reasoned update / no-impact / unknown assessment for each
  related layer; all H-NN hypotheses are accounted for, including items whose
  coverage is confirmed but intent provenance is unknown or historical.

### V-model test-design state (reverse.md §2.1)

- [ ] If `has_existing_tests=true`: `as-is-test-design` reconstruction is
  complete and will be handed to the routing-destination pair freeze gate.
- [ ] If `has_existing_tests=false`: `missing_pair_artifacts` in the gap
  register names every layer with a design artifact but no test-design. These
  layers cannot start coding at L7 until a test-design Issue is created and
  the corresponding pair-freeze gate (G3/G4/G5) is passed.

### Forward merge readiness

- [ ] `forward_routing` is one of: `L1`, `L3`, `L4`, `L5`, `gap-only`.
- [ ] Each gap links its existing/new destination Issue or backlog item;
  each unresolved-intent item is listed in the existing Reverse Issue with
  its reason and destination, and is excluded from recovered results.
  `gap-only` is linked to the relevant backlog/debt destination.
- [ ] Any invalidated Forward gates are named in `R4-gap-register.yaml`
  `invalidated_gates` list.
- [ ] No open gap is silently dropped: each unresolved item is deferred to debt
  or a GitHub Issue.

### Machine validation

- [ ] `ut-tdd vmodel lint` exits 0 (orphan count unchanged or reduced vs. R0
  baseline).
- [ ] `ut-tdd doctor` exits 0.
- [ ] `ut-tdd review --uncommitted` produces no blocking findings against the
  Reverse phase artifacts.

### Handover

- [ ] `.ut-tdd/handover/CURRENT.json` is updated to reflect Reverse closure and
  the routing destination Issue as the next active task.

## What RGC does NOT check

RGC does not verify that the routing destination's pair-freeze gate has been
passed -- that is a Forward-cycle obligation. RGC only confirms that Reverse
has provided all required inputs (R-phase artifacts, test-design state,
gap-register) for Forward to do so.

## After RGC passes

Record the RGC result and close the Reverse Issue. The subject scope now belongs to the routing
destination's Forward Issue. The routing destination's Pair freeze gate
(G1/G3/G4/G5) is the next blocking boundary before any L7 work begins.
