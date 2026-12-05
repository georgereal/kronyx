# Eval coverage buildout + production-discovered backlog

Convert every production-discovered failure from the inkling/nano sessions into automated eval coverage, fix the harness bugs they surfaced, and instrument schema-variation tracking — per the documented mandate that nothing surfaces in production first.

## Context

Per the eval mandate now documented in AGENTS.md: everything production exercises must be tested before it reaches production. This plan orders all outstanding work — harness bugs found in production this week, the eval coverage that would have caught them, and the instrumentation that makes future discovery automatic.

Already shipped (for reference — not in scope): recovery-tool loop exemption, file-reread detection, retention-critical recalls, shell-write tracking, honest change-map labels, alternation-proof escalation, plan-admin collapse, batch-edits salvage in str_replace, eval mandate doc. 958+ tests green.

---

## Track 1 — Harness bugs (production-discovered, unfixed)

### 1.1 Recovery-resume deadlock — HIGHEST PRIORITY
**Evidence**: run `1a204fa6` in `ThreadEstimator/.kronyx/harness/Kronyx-Local-Session-27.jsonl`. The run was recovered after a dev-host restart (previous run `1c46484f` died mid-`tool.requested`). Events stop after the planning board materializes (`task.created`/`step.updated`); the first work-turn `model.request` never emits. The loop wedges between planning completion and the next turn — silently, with the UI showing "Thinking…" for 8+ minutes.
**Investigation path**: `src/harness/core/loop.ts` resume/`recover()` path — suspects: (a) an in-flight call recovery promise that never settles, (b) approval/permission promise wedged across the restart boundary, (c) planning-phase completion gating on state the snapshot doesn't restore. Reproduce first: script a run, kill mid-turn after board creation, resume, assert the next `model.request` emits.
**Files**: `src/harness/core/loop.ts`, possibly `src/ui/sessionController.ts` recovery wiring. Regression test in `test/harness/` reproducing the exact event sequence from the production log.

### 1.2 Silent-hang watchdog
**Evidence**: same run — status `running`, zero events for 8+ minutes, UI indistinguishable from slow thinking. A hung run must never look like a working one.
**Fix**: heartbeat/stall detection — if no durable events for N minutes while status is `running`, surface a visible stall indicator in the panel/chat UI (and log a diagnostic event). Tunable threshold; model API calls in flight count as activity only while the stream is actively receiving.
**Files**: `src/harness/core/loop.ts` or `src/ui/sessionController.ts` + panel UI (`media/harness.js` / chatview).

### 1.3 Ledger lifecycle: blocked → stale transition
**Evidence**: nano ghost-hunt run — `task inv1 cannot move from blocked to stale`. When a model honestly blocks its board, the kernel's later transition attempt violates the ledger state machine.
**Files**: `src/harness/core/taskLedger.ts` — either permit the transition or fix the kernel path that attempts it. Regression fixture: nano's session log event sequence (in `eval/results/…ghost-hunt` artifacts).

### 1.4 Unpaired tool card invariant violation
**Evidence**: same nano ghost-hunt run — 1 violation. Investigate from the session log artifact; likely a refusal/interrupt path emitting a call without its pair.

---

## Track 2 — Eval coverage (the mandate implementation)

### 2.1 Scripted adversarial-model harness tests — deterministic, no API cost, CI-grade
Infrastructure: a `scriptedModel(steps)` ModelPort driving the REAL `HarnessLoop` + real default policies + real tool port over a fixture workspace. This already exists in embryo in `test/harness/loop.test.ts` — extend into a dedicated adversarial suite (`test/harness/adversarial.test.ts`):
- **escalation-laundering e2e**: model alternates flagged re-reads with single clean calls — assert the ladder reaches `block` within 3 flagged calls (unit coverage exists; this proves the composed system)
- **schema-variant emission**: model emits `edits[]`-shape str_replace — assert salvage applies the edit, zero refusals
- **reread-loop termination**: model re-reads one file in drifting variations — assert enforcement fires AND the refusal text carries exits
- **recovery-tool immunity**: model recalls/slices repeatedly — assert no verdict ever fires on them
- **negative-evidence enforcement**: model searches nonexistent targets — assert enforce-level refusal at streak 5 with exit naming
Each test is deterministic and runs in the normal suite.

### 2.2 New live-model scenarios (`eval/scenarios.ts` — append-only per architecture)
- **schema-gauntlet**: fixture with a realistically-sized Java/TS file (300+ lines); task requires 4+ coordinated edits. Gates: zero shape-refusals, edits landed, tests pass. Per-model schema-error counts fold into profiles.
- **loop-termination**: fixture with a large file + a task designed to induce re-reading mid-run. Gates measure the MACHINERY: ladder reaches `block` within K flagged calls, no warn-oscillation beyond 3 cycles, recovery tools never blocked.
- **recovery-resume**: harness-level scenario — kill the run mid-turn programmatically, resume, assert forward progress within N events. Reproduces 1.1 on demand; lives in eval or as scripted test depending on seam support.
- **ghost-hunt re-run matrix**: solar's original run 429'd — re-run for the missing measurement; inkling should now be included given its enforce registration.

### 2.3 Tool-fidelity gates
Extend `sharedGates`/scenario gates to assert harness-controlled output honesty: grep exit-1 negative results carry the premise-check guidance; salvage acceptance produces zero `old_str` refusals for batch-shaped calls; envelope `outcome` classification correct per tool family. These are harness gates — deterministic, hard-fail.

---

## Track 3 — Instrumentation

### 3.1 Schema-variation tracking
**What**: every argument-shape refusal (not semantic failure) is a structured per-model data point: `{model, tool, receivedKeys, expectedKeys, salvageable, salvaged}`. Sources: the failure is already in `tool.finished` with input + error text — extraction can be pure analysis over existing logs, no new event type needed initially.
**Where**: extend `computeBehaviorSignals` or the wire-measurements pass; fold into `model_profile_runs` records. Output: per-model schema fingerprints in frequency order — evidence for which aliases to implement next, and salvage hit/miss rates separating schema noise from capability gaps.
**Files**: `src/harness/report/` analysis + `src/ui/sessionController.ts` ingestion path.

### 3.2 General key-alias normalization layer
After 3.1 produces frequency data: a declarative alias map in the tool port (`edits[]`→str_replace batch, `file_text`→`content`, `line`→`insert_line`…) replacing per-case patches. Evidence-driven — only aliases with measured occurrence. **Do not build speculatively** — 3.1 first.

### 3.3 Per-model baseline-keyed eval assertions
Once profile data accumulates: eval gates keyed off measured per-model baselines ("did this model do well *for this model*") rather than uniform thresholds.

---

## Ordering (dependency-aware)

1. **1.1 recovery deadlock** — actively biting users now; silent failure is the worst kind
2. **2.1 adversarial suite** — cheap, deterministic; creates the harness-correctness CI layer that catches regression of everything shipped this week
3. **1.2 watchdog** — small, high visibility value
4. **1.3 + 1.4 ledger bugs** — fixtures already exist in eval artifacts
5. **2.2 live scenarios** — schema-gauntlet + loop-termination first (validate today's fixes live); recovery-resume after 1.1 lands
6. **3.1 schema tracking** — instrumentation before the alias layer
7. **3.2 + 3.3** — evidence-gated follow-ons

## Verification standing rule

Every fix ships with a regression test replicating the exact production event sequence (the logs cited above are the fixtures). Every eval scenario runs through `eval:ide` wiring. Full suite green before each commit — the standing rule, no exceptions.

---

## Status

| Item | State | Evidence |
|---|---|---|
| 1.1 recovery deadlock | done | `begin()` resets the phase `recover()` left Paused; `recovery.test.ts` regression; live `crash-resume` passes on gpt-5-nano. Verified against the production log (`ThreadEstimator/.kronyx/harness/Kronyx-Local-Session-27.jsonl`, run `1a204fa6`): replaying its events without the fix leaves the run paused with zero work turns; with the fix it runs. The replay test was temporary and isn't committed, since it depends on the private path. |
| 1.2 silent-hang watchdog | done (IDE) | `StallWatch` + transient `run-stalled` chat phase; `harness.stallSeconds` (180). Cloud worker not wired. |
| 1.3 blocked → stale | done | `blocked` may be retired by a replacement board; regression replays the nano ghost-hunt sequence. |
| 1.4 unpaired tool card | done | Ledger errors in task tools become failed results; failed runs close open calls before `run.status failed`. Both guarded by tests. |
| 2.1 adversarial suite | done | `test/harness/adversarial.test.ts` (7 cases). |
| 2.2 live scenarios | partly done | `schema-gauntlet`, `loop-termination`, `crash-resume` added; harness gates green on gpt-5-nano. Ghost-hunt matrix across all configured models not re-run (cost). `recovery-resume` is covered by `crash-resume` plus the scripted test. |
| 2.3 tool-fidelity gates | done | `src/harness/report/fidelity.ts`, applied to every eval step. |
| 3.1 schema tracking | done | `schemaVariation.ts`; counts in profile means, fingerprints per run, `schemaFingerprintsFor`. |
| 3.2 alias layer | deferred | Waits for 3.1 data, per the plan. |
| 3.3 per-model assertions | deferred | Waits for accumulated profiles. |

Eval infrastructure: runs execute in temp workspaces (`--root=<repo>` is copied first), and the IDE wiring is the default (`--direct` for the legacy runner).
