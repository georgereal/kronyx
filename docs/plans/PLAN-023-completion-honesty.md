# PLAN-023: completion honesty — the nano inversion (handoff brief)

## Context

Traced 2026-12-05 after the solar steering work (commit 311b105). gpt-5-nano ran the
ThreadEstimator ExcelReader eval (`--model=openai/gpt-5-nano`, code mode, 150 turns):
eval reported "converged" in 65 turns — but the artifact was wrong: `new XSSFWorkbook(fis)`
still in the production read path (ExcelReader.java line 44), 3/11 original tests failing,
no test additions. Nano convinced the harness of completion it had not achieved.

## The trace (nano eval log, decisive facts)

- t1–t4 (plan p2, real acceptance commands) created seq 91, went STALE at seq 168
  when the model replanned to p3 — never verified.
- t5–t8 (p3) created seq 172. Seven divergence episodes x2–x7 (seq 205–376) absorbed
  ALL the implementation writes while the plan tasks starved.
- t5 blocked seq 425 ("signaled step(s) never completed: s1"); t6–t8 cascade-blocked
  behind it. Blocked tasks are not open work, so open.length === 0 and the run
  completed — the eval scored finish.blocked as "converged".
- ZERO command acceptance verdicts executed in the entire run: no command-acceptance
  task ever lived long enough to reach verification.

## The design knot (why this is not a small fix)

Divergence episodes open only when a call matches NO open step signal. x2–x7 ran
WHILE t5–t8 were open — so those writes genuinely failed to match s1's signal
(too-specific path/tool semantics). The evidence is not misfiled; it never matched.
Loosening match-at-close risks rubber-stamping unrelated writes (the lie signals
exist to prevent); keeping strictness preserves the inversion. Probable right shape:
tiered — at block time, if unmatched writes plausibly serve the step, force the model
to confirm the mapping explicitly (task_step_update with evidence) or re-verify,
rather than auto-close OR cascade-block. DECISION NEEDED from the user on strictness.

## Holes in priority order

1. Evidence starvation: divergence does the work, plan steps never close (this knot).
2. finish.blocked-cascade counting as completion/convergence — both in kernel run
   status and in eval gate scoring ("model converged" is a categorization lie).
3. Acceptance staleness (writes after verdict) — feature ALREADY IMPLEMENTED in the
   working tree: reverifyStaleAcceptance in loop.ts (finish-time re-verify, reopen
   done→in_progress, transition table updated in taskLedger.ts). Compiles, targeted
   tests green. Regression test in test/harness/board.test.ts ("reopens done tasks…")
   is RED: compressed scripted fixtures can't interleave verification between
   mutations (closeBoard fires after both writes) — needs a fixture shape where
   verification genuinely lands mid-run, or closeBoard timing understanding first.
   NOTE: staleness is downstream — it cannot fire when no verdict exists (nano's case).

## Validation path

1. Decide signal-strictness policy with the user, implement, adversarial fixtures.
2. Fix or rewrite the red regression test; npm run check green.
3. Eval matrix: `npm run eval:ide -- --model=openai/gpt-5-nano --task="…" --root=/Users/jacobgeorge/Projects/ThreadEstimator --mode=code --turns=150`
   (full task text in shell history / eval results dirs). Then solar. Verify
   artifacts INDEPENDENTLY: grep -c XSSFWorkbook ExcelReader.java, mvn -o test counts
   (never trust pipeline exit codes — pipefail note), test-file diff vs original.
4. Commit everything as one completion-honesty change.

## Traps learned this session (do not re-learn)

- `npm run eval` without --model runs the WHOLE ladder in sequence; before the fix
  in eval/cli.ts all models shared ONE workspace copy (cross-model contamination —
  invalidates any postmortem that doesn't check which model wrote the file).
- Acceptance "passes" in eval narratives were often the model's own mvn invocations,
  not harness verifier.result events — verifier.result with a command field is the
  only harness verdict. Nano's run had ZERO of them.
- finish.blocked still yields run.status completed — check for the note, not the status.
- reasoning effort opt-ins starve weak models of visible output (solar); pipefail is
  already harness-enforced for model commands but NOT for your own forensic shell.
