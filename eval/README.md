# Live harness evaluation

`npm run eval` — runs real plan-mode and code-mode tasks against a real model in
a throwaway fixture workspace, then gates the quality parameters we otherwise
inspect by hand: board health, chat alignment (events replayed through the real
`toViewEvents` seam), approval-loop shape, file-write verification (including an
independent `node --test` re-run), divergence, context growth, tool envelopes.

## Selected VS Code runs

These examples show how [Kronyx](../README.md) checks coding tasks with open-weight models. Each row is one recorded run. Checks include task-specific requirements and agent behavior. Their counts vary by scenario and build, so the table cannot establish an overall success rate.

| Task | Model | Guidance | Checks passed | Input / output tokens |
| --- | --- | --- | ---: | ---: |
| CSV input | Qwen3 Coder Next | L1 scaffolded | 23/23 | 430,246 / 6,931 |
| [Node.js pagination](projects/node-pages/start/README.md) | Nemotron 3.5 Lightning | L0 supervised | 23/23 | 69,614 / 1,659 |
| Excel streaming | Qwen3 Coder Next | L0 supervised | 32/33 | 446,227 / 13,554 |
| Excel streaming | Kimi K2.7 Code | L0 supervised | 31/33 | 451,650 / 25,568 |

Both Excel runs reported completion. The project check for skipping rows without a value failed in both. The Kimi run also missed a check for exercising string formula results. For a separate investigation of what the model could see during repair, read the [Qwen request audit](../docs/reports/qwen-capability-audit-2026-12-17.md).

Recorded IDE matrices were `csv-qwen-v1-r1` (build `dea23025155a90a9`), `tiers-r6-node-pages-2` (build `bb2415fa98967308`) and `excel-qwen-kimi-r1` (build `c6162867853e5c76`). Raw local run logs are excluded from the repository.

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
