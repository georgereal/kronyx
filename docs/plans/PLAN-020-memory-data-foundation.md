# PLAN-020: Memory data foundation — run intelligence, per-model profiles, and the feedback loop

- Status: Proposed
- Owner: Jacob
- Created: 2026-11-30
- Decided: -
- Closed: -
- Related: PLAN-006, PLAN-019

## Context

The dumb-harness refactor plus the live eval harness (`eval/`) produced something
PLAN-006 never assumed would exist: **structured, comparable, per-run quality
data** — board lifecycles, token curves, divergence episodes, gate results,
reasoning shape — across multiple structurally different models. Two design
commitments now govern everything built on it:

1. Harness intelligence returns, but every rule is evidence-grounded and
   eval-verified: it must keep all gates green on at least two structurally
   different models AND measurably improve the target metric, or it is reverted.
2. The run data is the memory substrate. Memory is not a separate system that
   happens to learn — it is the accumulation of measured run outcomes, queryable
   by future runs.

## Proposal

### A. Per-model behavioral profiles — persisted, measured, adaptive

Today `BehaviorProfile` (`src/harness/behaviors/`) is static per-provider config.
It becomes measured-and-learned adaptation, persisted in SQLite (IDE) and Mongo
(cloud) behind the existing store-shape duality (`src/context/knowledge/`).

**Record** — keyed `(providerId, modelId)`:

```
modelProfile: {
  providerId, modelId,
  runs: number,
  // convergence
  avgTurns, p50Turns, avgInputTokens, avgGrowthRatio, completionRate,
  // behavioral signals (rates per run)
  rereadRate,            // unchanged-read repeats / reads
  verificationAfterGreenRate, // run_command calls after board green / all run_commands — the solar anxiety measure
  boardChurnRate,        // task_replace + manual task_step_update / tasks — how much the model fights the ledger
  divergenceRate,        // divergence episodes / runs
  refusalRecoveryRate,   // refusals followed by correct action / refusals
  // classification — derived, re-computed on each write
  traits: string[],      // ["anxious-verifier"] | ["hesitant-reader"] | ["decisive"] | combinations
  // evidence
  evalRuns: number, liveRuns: number,   // eval-sourced vs production-sourced
  updatedAt, firstSeenAt
}
```

**Writes** — two ingestion paths, one writer:
- eval: `eval/cli.ts` already computes every signal in `analysis.json` — one
  `profileStore.ingest(analysis)` call per scenario.
- production: at run completion, the harness report extraction (which already
  computes board lifecycle/divergence/turns) feeds the same writer, tagged
  `liveRuns`.

**Reads** — `resolveBehaviorProfile` consults the store after static resolution:
measured per-model adjustments (loop-detector thresholds, budget margins, note
verbosity) override static defaults only when `runs` clears a confidence floor
(say 3+) — below it the static profile governs. Every adaptation is logged in
the manifest so the eval can measure whether adaptation helps.

### B. Run-outcome records — the memory episodes tier

PLAN-006's "episodes" tier materializes as run-outcome records: one per run,
already shaped by `report.ts` extraction — objective, outcome, board lifecycle,
friction events, divergence with causes, token curve, gates (for evals). These
are the retrieval corpus: a future run facing "add a function to a small repo"
recalls how past runs solved it — which verification command worked, where the
model flailed, what the failure signatures were.

Storage: SQLite `knowledge` store in the IDE (records table already exists per
PLAN-006 shape), `harness_reports`-adjacent collection in Mongo. The vector
index embeds objective + outcome + failure signatures — enough for
similarity retrieval without embedding full transcripts.

### C. The feedback loop — how memory enters a run

`RecallProvider` is already the policy seam. It gains two query shapes:
- **episodic**: similar past tasks → their winning verification commands, file
  patterns, failure signatures (compact digest, capped tokens)
- **model-behavioral**: not injected as text — consumed structurally by
  `resolveBehaviorProfile` (section A)

Recall injection stays honest in the manifest (a `recall` component with its own
token accounting) so context-growth gates measure its cost.

### D. Intelligence rules — the verification harness

Every rule ships with: trigger scenario(s) in `eval/scenarios.ts`, target metric,
and a two-model pass bar. Rules live in the steering policy as before — the
difference is evidentiary discipline, not mechanism. First candidate:
completion-momentum (announce green-ness evidence when the board goes green).

## Open questions

- Trait classification thresholds — initial values need data from more models
  before they mean anything; start with raw signals, classify conservatively.
- Whether eval-sourced and production-sourced runs weight differently in
  adaptation decisions (evals are adversarially simple; production is noisy).

## Decision and reason

Pending.

## Work log

- 2026-11-30: proposed off the back of the live-eval harness and the dumb-harness
  refactor; per-model persistence requirement confirmed (SQLite/Mongo duality).

## Implementation status (2026-11-30)

**Done — the data foundation is live on all three ingestion paths:**
- `src/context/knowledge/modelProfiles.ts` — the store contract: `RunProfileSignals`, `foldRunIntoProfile` (pure, storage-agnostic), `deriveTraits` (evidence thresholds, `insufficient-data` floor below 2 runs), sqlite migration + ingestion. Raw per-run records retained in `model_profile_runs` for re-derivation.
- `src/harness/report/behaviorSignals.ts` — the single source of truth for signal extraction, pure over the durable event stream. Eval and both production hosts compute identical numbers because they share this module.
- **Eval ingestion** — automatic after every scenario; `--profiles` prints the accumulated comparison table; `--backfill [--fresh]` re-analyzes raw session.jsonl artifacts with the current analyzer, so new signals apply retroactively. Zero-turn runs (invalid model id, upstream error) are never ingested — no model contact means no behavioral signal.
- **IDE ingestion** — `sessionController.runOnHarness` folds every production run into the shared sqlite store at completion. Observability-only: ingestion failure never fails a run.
- **Cloud ingestion** — the worker's `persistHarnessReport` folds into mongo `model_profiles` (global — profiles describe the model, not the user) + `model_profile_runs` (uid-attributed for audit, numeric signals only, never content).

**First measured traits from real data:** solar-mini-4-5 = `board-self-manager, converges-despite-friction` (55% manual-close rate — it does the harness's bookkeeping by hand); nemotron-3.5-lightning = `decisive`.

## Remaining: the consumption side (next iteration)

`BehaviorProfile` adaptation — measured traits feeding `resolveBehaviorProfile` overrides. Design constraints carried from the user:
1. Every adaptation ships eval-verified on two structurally different models with a metric improvement, same bar as the completion-momentum rule.
2. Adaptations activate only past the evidence floor (n≥2, convergence data present) — below it, static defaults.
3. First candidates, ordered by measured signal strength: (a) `board-self-manager` models get system-prompt guidance that step closure is harness-owned — recovering the tokens they spend on `task_step_update`; (b) `anxious-verifier` models get a strengthened completion-momentum note variant citing their own verification history. Each is a Tier-1 advisory change, never a block.
4. The eval is the verification instrument: trait-flipping adaptations must show in `--profiles` deltas across runs.

Mongo/sqlite duality note: the same fold logic serves both because `foldRunIntoProfile` is pure; the mongo mirror stores the folded document shape directly.
