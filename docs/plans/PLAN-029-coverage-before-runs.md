# PLAN-029: cover the cases before a run finds them

Status: steps 1 to 4 built 2026-12-30, offline only. No live run yet; step 5 needs approval.

## Results (2026-12-30)

| Goal | Result |
|---|---|
| Known faults: at least 90% right, none wrong | 142 of 149 right (95%): build 35 of 35, program 107 of 114. **4 wrong**, 1 silent, 2 not noticed by any check. The "none wrong" goal is not met |
| Every javac message a model can cause has a sample and a correction or a plain answer | Met: 223 samples. 49 get a correction that compiles, 174 get the rule in words, none get nothing (150 of about 205 did before) |
| Stuck turns with no cause or edit: under 20% | 14%, from 59%. Measured on every fourth stuck stretch (187 of 943 turns); 18 stretches could not be rebuilt |
| Suite and replay show nothing new failing | Met: the replay of all recorded runs has no new failure and one fixed |

- **The four wrong ones** (`maze/diagonal-move`, `maze/edge-left-out`, `shifts/clock-factor`, `visits/bad-line-zero`): the message lists true values from the run, but the faulty line is not among them. No false cause is stated.
- **Untuned score.** Two of the programs (visits, grades) were written after the mechanism. They scored 15 of 26 before anything was changed for them. Expect new programs to land nearer to that than to 95%.
- **Commands:** `npm run fault-score`, `npm run message-score`, `npm run stuck-turns -- --today --every=4`.
- **Hint corpus:** 1,621 of 1,960 recorded errors get a hint (1,452 before). All 329 corrected lines were compiled, and each removed its error.
- **These scores do not show what a model does with a message.** Only a live run does.

## Why we keep missing cases

1. **We add rules from one run at a time.** Each run shows one or two new failures, so each round fixes one or two.
2. **The scores do not ask the right question.** The hint corpus asks "was there a hint?" and the replay asks "did the message change?". Neither asks "does following the message fix the failure?". r38's line 83 had a hint and would have scored as covered.
3. **Every live run uses the same task and similar programs.** Cases that task never causes are not in any score.

## What was measured (2026-12-29)

Today's code was asked for its `Next:` message at every stuck turn of the 39 adv-focus runs. A stuck turn is one that starts with exactly the same failure as the turn before: 943 of about 1,700 turns.

| Failure | Stuck turns | Exact edit or cause given | Line shown, no cause | No place given |
|---|---|---|---|---|
| Failing check (wrong or missing output, exit code) | 712 | 382 | 146 | 184 |
| Build error | 209 | 7 | 201 | 1 |
| Red tests | 22 | 0 | 18 | 4 |

So 554 of the 943 stuck turns (59%) get no cause. "Cause given" is not proof that the cause is right; that is not measured yet. The recorded models saw older messages, so this measures what we would say, not what a model would do.

- **Compiler messages:** javac 25 has 511 error messages. The corpus (1,960 errors, 112+ runs) contains about 44 of them. "Cannot find symbol" and type mismatches are 1,123 of the 1,960.
- **Hints:** 323 errors get a corrected line, 1,129 get words only, 508 get nothing (175 of those are past the first six errors of a build, 333 are not).
- **Refused edits in the adv-focus runs:** 233. Brackets 75, text not in the file 39, no change 33, does not parse 25.

## The approach

Three general mechanisms in place of many small rules, and a score with known answers.

### Step 1. A score with known answers
- Take correct programs of at least three different kinds, not only ThreadEstimator, and put one known fault in each copy: a dropped row, a wrong type, an extra argument, a lost counter, a wrong exit code, and so on.
- For each copy: does the message name the faulty line, and does following it fix the fault? Three results: right, silent, wrong. **Wrong is worse than silent.**
- Sort javac's 511 messages into those a model can cause in ordinary code and those it cannot. Each one in the first group gets a small sample file.
- Add the stuck-turn table above as a command, so every change shows its effect on all recorded runs.

### Step 2. The five r38 fixes
1. Several type errors from one declaration: name that line and its correction.
2. A call that fits no method: name the extra, missing or wrong argument.
3. Ask for a block rewrite only when the fix is inside the block, and keep the other errors in the message.
4. A number changed inside a method: return it or keep it in a field, never pass it in as an `int`.
5. Repeated refused edits: name the lines that do not belong, keep only the newest copy for every edit tool, and return only tool output from log reads.

### Step 3. Build errors: try the fix before suggesting it
The harness makes a few candidate fixes (change the declared type, drop the argument, add the import), compiles each in a copy, and suggests only one that removes the error and adds none. This covers messages we have no rule for, and stops suggestions that do not work. A fix that compiles can still be wrong (r38's `int` counter), so changes to what the program does are suggested, never made by the harness.

### Step 4. Failing checks: follow the value through the running program
The harness can already stop a failing run and read its variables. Extend that: follow the input row that should have been printed and report the last line that still had it and the line that dropped or changed it. One mechanism for missing rows, wrong values, missing messages and wrong exit codes, in place of a source-reading rule for each. This is the largest group: 330 stuck turns with no cause.

### Step 5. One live run
Only when steps 1 to 4 pass, and only with approval.

## Done when
- No wrong answers on the seeded faults, and at least 90% right.
- Every javac message in the first group has a sample, and its suggestion compiles or the message says plainly that there is none.
- Stuck turns with no cause fall from 59% to under 20% on the recorded runs.
- The full suite and the replay show nothing new failing.

## Limits
This cannot list every way a model can write a wrong program. It covers the compiler's messages and our own refusals fully, and the common kinds of wrong output by mechanism. The language-specific parts stay in `src/languages/java/`.
