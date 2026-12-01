# PLAN-021: Investigation-first planning — evidence before authority, and the plan-mode inversion

- Status: Proposed
- Owner: Jacob
- Created: 2026-12-01
- Decided: -
- Closed: -
- Related: PLAN-019, PLAN-020

## Context

Two production-observed defects share one root shape: **a control structure
authored without evidence, then treated as ground truth.**

1. **The board-mirror circularity (plan mode).** The planner call decomposes the
   task into a board; the model investigates; then the model is told to author
   the plan document. The board is the only plan-shaped structure in its
   context — small models imitate the dominant structure they see — so the
   deliverable becomes a serialization of working state. Verified in production
   (ThreadEstimator, 2026-11-30): the "plan" document was the board, echo
   format included. Three defense layers now hold the boundary (instructions,
   echo stripping, pre-execution mirror interception), but they are cost and
   complexity defending against a problem the architecture creates. The board
   and the document are two representations of one plan, authored in the wrong
   order: working state first, deliverable second.

2. **The blind planner (code mode).** The planner call happens before any
   investigation — it has read nothing, so the board is a plausible generic
   decomposition rather than a plan informed by the workspace. Execution then
   inherits a board shaped by ignorance, and drift detection scores the model
   against a guess. In fixture-scale evals this cost is invisible; real
   workspaces are where blind boards mislead.

Both defects disappear under one reordering:

```
today:      prompt → blind plan → investigate → execute
proposed:   prompt → investigate → informed plan → execute
```

The investigation reads the workspace as it actually is — the code, the docs,
the existing `plans/*.md` artifacts, the cross-run memory index (PLAN-020
run-history push) — and the plan is authored *after* that evidence exists.
What the investigation culminates in is the only difference between modes:

- **plan mode**: the informed plan IS the document — the deliverable, user
  language, primary artifact. The board (if any) is derived working state,
  downstream of the document. The copy direction reverses: document → board
  instead of board → document, which is what makes mirroring architecturally
  impossible rather than forbidden.
- **code mode**: the informed plan IS the board — registered by the model
  itself once it has evidence. No document ceremony: code is the deliverable,
  and small tasks never grow artifacts they don't need.

The prompt remains the primary directive throughout. Investigation is in
service of the ask, never an expansion of it — the harness's existing drift
machinery measures divergence from the original prompt, not from the blind
sketch.

## Proposal

### A. Investigation-first run shape

The run opens with an investigation phase, not a planner call:

1. **Investigation scaffolding, minimal and explicit.** The initial board is a
   sketch — investigation-shaped only ("survey the relevant code/docs",
   "read the prior artifacts"). Its purpose is scaffolding for small models
   (zero-grounding behavior is real and measured), not authority. It carries
   no implementation steps, so nothing downstream is anchored to guesses.
2. **Investigation executes** with the full context surface: workspace code
   and docs, prior plan documents (now readable — the plans-dir split-brain is
   fixed), the run-history memory index.
3. **The informed plan is authored with evidence.** Plan mode: the model
   writes the deliverable document directly — the mirror inversion is complete
   because there is no implementation board in context to imitate. Code mode:
   the model registers the real board itself (`task_replace` atomic replan,
   existing machinery), replacing the sketch wholesale.
4. **Drift scoring re-anchors.** Divergence is measured against the informed
   plan and the original prompt — never against the sketch. The sketch is
   explicitly superseded, so replacing it is the designed path, not churn.

### B. Plan-mode inversion

- The document is authored as the primary act; `save_plan` remains the
  completion criterion.
- The planner-call board for implementation steps disappears in plan mode —
  there is nothing plan-shaped in context to mirror. (Investigation steps may
  remain as the thin scaffold of A.1.)
- The mirror interception stays as defense-in-depth but becomes nearly
  unreachable — correct: enforce what should be rare, don't depend on it.

### C. Verification — the eval gates every stage

Migration proceeds in stages, each held to the standing bar: harness
invariants green on at least two structurally different models, plus
measurable improvement in the target metric, or reverted.

1. **Stage 1 — informed replan in code mode.** Investigation-first sketch +
   expected `task_replace` replan. Target metric: grounding reads before the
   first write/edit (should rise), convergence unchanged, token delta bounded.
   The eval's existing scenarios measure all of it; the memory-continuation
   sequence exercises the cross-run context path.
2. **Stage 2 — plan-mode inversion.** Document-first plan mode. Target
   metrics: mirror interception never fires (measured — today it fires in
   production), plan-document quality gates unchanged or better, drill-down
   usage in continuation runs.
3. **Stage 3 — drift re-anchoring.** Score drift against informed plans only.
   Target metric: divergence-episode rate on real-shaped tasks (the eval may
   need a harder scenario to discriminate — worth adding one deliberately).

### D. What does not change

- The board is load-bearing and stays: termination gating, evidence closure,
  compaction-surviving memory, divergence detection. This plan reorders when
  the board is authored and what it is derived from — it does not weaken
  execution control. If anything control becomes more honest, because drift
  is measured against intent the model actually owns.
- The capability-marker direction (PLAN-020): graduated scaffolding remains
  the endgame — how MUCH investigation scaffolding a model needs is exactly
  the kind of thing the profiles should eventually decide per model, measured.

## Open questions

- How thin can the investigation sketch go before zero-grounding regression
  returns? (Stage 1's eval data answers — do not pre-decide.)
- Should the informed replan in code mode be prompted by the harness at a
  fixed point ("investigation steps closed → replan now") or left to the
  model's judgment with a steering note? Evidence-first: try the steering
  note, measure whether small models replan reliably.
- Plan documents as implementation input: when a later code-mode run
  implements a saved plan, the document is already evidence — investigation
  may be partially redundant. Reuse-vs-reinvestigate heuristics belong to the
  memory work, not this plan.
