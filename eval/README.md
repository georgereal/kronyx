# Live harness evaluation

`npm run eval` — runs real plan-mode and code-mode tasks against a real model in
a throwaway fixture workspace, then gates the quality parameters we otherwise
inspect by hand: board health, chat alignment (events replayed through the real
`toViewEvents` seam), approval-loop shape, file-write verification (including an
independent `node --test` re-run), divergence, context growth, tool envelopes.

## Setup

`.env.eval` at the repo root (gitignored):

```
KRONYX_EVAL_PROVIDER=vercel-ai-gateway   # or openai
KRONYX_EVAL_BASE_URL=https://...         # omit for openai default
KRONYX_EVAL_API_KEY=...
KRONYX_EVAL_MODEL=gpt-5-nano
```

## Use

```
npm run eval                          # all scenarios, exits non-zero on gate failure
node scripts/eval-live.mjs --scenario=code-multiply   # one scenario
node scripts/eval-live.mjs -- --no-diff               # skip previous-run comparison
```

Artifacts land in `eval/results/<timestamp>/`:
- `report.md` — gates table, metrics with previous-run deltas, token curve, final chat text
- `report.json` — machine-readable per-scenario analysis
- `<scenario>/analysis.json` + `session.jsonl` — raw evidence

Development loop: change harness behavior → `npm run eval` → read the report's
delta column. The engine (`eval/engine.ts`) is vitest-free; gates are data in
`eval/scenarios.ts` — add a scenario by appending one object.

## Scenarios

- `plan-multiply` — plan-mode delivery, strict read-only contract
- `code-multiply` — implementation + verification loop
- `multi-task-feature` — two independent workstreams in one run; exercises
  cross-task closeout and per-task context hygiene

Gates are classified `harness` (hard-fail invariants the harness controls)
vs `model` (competence measurements — reported, profiled, never failing the
eval). Steering-correctness gates verify the intelligence layer's firing
contract: advisory rules must fire when their evidence condition holds and
never before it.

## Model profiles

Every eval run folds its behavioral signals into `eval/profiles.sqlite` —
the persistent per-model memory (PLAN-020). Zero-turn runs (invalid model
ids, upstream errors) carry no behavioral signal and are not ingested.

```
node scripts/eval-live.mjs --profiles    # accumulated comparison table
node scripts/eval-live.mjs --backfill    # re-ingest artifacts (--fresh rebuilds)
```

Backfill re-analyzes raw `session.jsonl` events with the *current* analyzer,
so newly added signals apply retroactively to every preserved run.
