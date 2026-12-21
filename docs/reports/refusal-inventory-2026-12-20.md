# Refusal and steering inventory — 2026-12-20

Every place the harness stops, refuses, blocks or pauses a model call, grouped by who decides.
Each row names the trigger, what it refuses, and whether it can refuse a legitimate action.
"Relevant-case risk" is the reviewer's judgment from the code, not a measured rate; measure it with
step replay and the trace before changing a rule.

Refusal text in the event log always starts with `Refused by <rule>:` or `Blocked:` (loop control),
which is how the trace, recap and analytics identify a refusal.

## A. Tool-level refusals (the tool itself throws)

| # | Where | Trigger | What it blocks | Relevant-case risk |
|---|---|---|---|---|
| A1 | `src/tools/fileTools.ts` `readText` | file not found | read/edit of a missing path | low: now gives a same-name hint |
| A2 | `fileTools.ts` `readText` | directory, >2 MB, binary (NUL byte) | reads | low |
| A3 | `fileTools.ts` `runEditScript` | script run failed / no target changed | script-form edit | medium: "changed none" fires when the patterns are right but the file already matched |
| A4 | `fileTools.ts` `edit_file` | edit matched nothing / several places / empty old_text | each edit | low: message carries current text; skipped edits report, rest apply |
| A5 | `fileTools.ts` `edit_file` | `path` missing | call | low |
| A6 | `fileTools.ts` `file_editor` | unknown command, missing old_str/new_str, undo with empty stack | call | low |
| A7 | `fileTools.ts` line ~1154 | array argument missing/invalid, with received keys | any tool with array input | low: salvage already handles most |
| A8 | `fileTools.ts` `memory_write` | empty fact | memory write | none |
| A9 | `runCommand` (`fileTools.ts` ~618) | `cd` into a missing directory | command | low, has the root path hint |
| A10 | `src/harness/core/taskLedger.ts` (`LedgerError`, 7 throws) | unknown task id, invalid step transition, illegal state move, acceptance problems (prose words, test-skipping flags) | board tools | medium: unknown-id and acceptance-prose refusals are correct only when the replacement is one the model can see; see B-rows on board ids |

Python-source scripts (formerly a refusal in `runEditScript`) now run under `python3 -I -`.
That refusal is removed.

## B. Harness steering rules (`src/harness/defaults/*`, `src/harness/behaviors/solarSteering.ts`)

Each rule has an id, a `deny` or `note` verdict, and a scope (all models, or a profile).

| # | Rule id | File:line | Verdict | Trigger | Relevant-case risk |
|---|---|---|---|---|---|
| B1 | `list.repeat` | `defaults/steering.ts:140` | deny | exact repeat of a list call | low |
| B2 | `finish.open-work` | `steering.ts:186` | deny (stop) | stop with open board work | medium: stops a finish that is correct when remaining work is genuinely out of scope |
| B3 | `step.grounding` | `steering.ts:213` (4 sub-messages, 237–272) | deny | a step marked done without proof in its window | medium: all-reads window refuses a legitimate investigation step |
| B4 | `plan.discipline` | `steering.ts:303` | deny | off-task document references | medium |
| B5 | `implementation.verify-starvation` (+ `.state`) | `steering.ts:364,388` | deny, then harness runs the check after 2 refusals | model avoids running verification | low |
| B6 | `board.divergence-cap` | `steering.ts:435` | deny | divergence beyond cap | medium: caps work that is on-plan but unplanned |
| B7 | `implementation.verify-before-reconstruction` (+ `.state`) | `steering.ts:582,663` | deny | reads after a failed verify beyond budget | **high**: this is the edit-only lock; it refuses reads a model needs to rebuild a repair |
| B8 | `implementation.verify-failure-repair` | `steering.ts:720` | note | failed verify | low (note) |
| B9 | `implementation.error-trend` | `steering.ts:756` | note | failure trend | low |
| B10 | `implementation.verify-success-next-step` | `steering.ts:795` | note | passing verify | low |
| B11 | `implementation.build-next-step` | `steering.ts:833` | note | build step | low |
| B12 | `write.binary-placeholder` | `steering.ts:859` | deny | text write to binary fixture (.xlsx/.pdf) | medium: refuses a text write that a model writes deliberately, e.g. a generator script |
| B13 | `edit.landed-record`, `edit.reverts-landed` | `steering.ts:885,904` | note / deny | edit reverts a landed edit | medium |
| B14 | `implementation.caller-broken` (+ `.state`) | `defaults/callerBroken.ts:107,132` | note | signature mismatch in unwritten caller | low |
| B15 | `implementation.symbol-grounding` (+ `.state`) | `defaults/symbolGrounding.ts:265,317` | note | unresolved symbol | low |
| B16 | `implementation.done-criteria` | `defaults/doneCriteria.ts:81` | note | forbidden symbol still constructed | low |
| B17 | `integration.first` (+ `.state`) | `defaults/integrationFirst.ts:40,68` | deny (profile only) | writes deepen an orphan-file pile | medium: profile-scoped; refuses writes that may be the next integration step |
| B18 | `replan.needs-evidence` (+ `.state`) | `defaults/replanEvidence.ts:32,54` | deny (solar, tight) | second task_replace with no evidence | low |
| B19 | `checkpoint.snapshot-on-green`, `checkpoint.offer-rollback` | `defaults/checkpointRecovery.ts:38,53` | note | green build / rollback offer | none |
| B20 | `classpath.facts` | `defaults/classpathFacts.ts:28` | fact | classpath facts | none (fact, not refusal) |
| B21 | `edit.script-snapshot`, `edit.script-content` | `defaults/scriptEditNotes.ts:56,66` | note | script edits | none |
| B22 | `solar.shell-read` | `behaviors/solarSteering.ts:47` | deny (solar) | shell read | medium |
| B23 | `solar.large-write-increments` | `solarSteering.ts:62` | deny (solar) | write over 6000 inserted chars | **medium**: refuses a large correct write; the steer is "skeleton plus increments", which is data the model may not need |
| B24 | `solar.rewrite-churn` | `solarSteering.ts:82` | deny (solar) | shrinking overwrite under half the lines | **medium**: refuses intentional restructuring; the escape is an edit with deletions |
| B25 | `circuitBreaker` rule | `defaults/circuitBreaker.ts:85` | deny | repeated tool failure (circuit open) | medium |
| B26 | `rewriteCheckpoint` | `defaults/rewriteCheckpoint.ts:95` | deny when enforced | whole-file rewrite that drops public declarations | medium |

## C. Loop control (`src/harness/core/loop.ts`, `defaults/loopControl.ts`)

Escalation ladder: warn → block → strip → pause. Read-only calls cap at block.

| # | Trigger | Output | Relevant-case risk |
|---|---|---|---|
| C1 | repeat detector (identical calls since last write) | `Blocked: this call repeats earlier calls (...)` | low since r31 fix (refreshed records) |
| C2 | failure streak / stuck | same `Blocked:` text | fixed for refreshed edits; still fires on identical failing reruns |
| C3 | file re-read | block/warn | medium |
| C4 | alternation | block | low |
| C5 | `force.edit-only` lock (read budget after failure) | `steer.note` plus refused reads | **high**: bounded reads but no way to read a file the model needs to form a repair |
| C6 | `hideRefusedTools` (after 2 refusals) | tool removed from offered set | medium |
| C7 | `budget.ceiling` | pause | by design |
| C8 | `evidence.negative` | `Refused by evidence.negative: investigation is suspended` | medium |
| C9 | `write.history-placeholder` | refuses a write that contains the replay placeholder | low |
| C10 | `force.no-revert` | refuses a write that puts back a forbidden construct | medium |

## D. Mode and permission guards (`src/agent/guards/`)

| # | Guard | Trigger | Relevant-case risk |
|---|---|---|---|
| D1 | `repeatGuard` | repeat in the agent pipeline | low |
| D2 | `modeGuard` | side-effecting tools in ask/plan; plan-mode writes outside plans dir | low: by design |
| D3 | `permissionGuard` | permission rule | by design |
| D4 | `approvalGuard` | user denied | by design |

## Observations

1. The high-risk rows (B7, C5, B23, B24, B3, B12) are the ones that stop legitimate work by policy. They are exactly the kind of rule
   the user has said should be data, not code.
2. Several rules are already profile-scoped (B17, B22–B24, B18), which means the capability-based
   selection exists in code but is spread across `behaviors/` files and `defaults/`.
3. Tool-level throws (A-rows) are mostly correct because they carry the current state. They are the model we want:
   a refusal that names the fix and the current state.
4. Notes (B8–B11, B14–B16, B19, B21) cost tokens on every replay and have no measured effect yet. Under the objective in AGENTS.md
   they are guilty until proven cheap, so each needs a cost metric before it stays.

## Next step (not yet built)

A rule-set store: each rule as a record with id, verdict, trigger spec, message template, scope (model class, profile, autonomy tier),
owner, and the eval evidence that justified it. The harness loads the matching set at run start and writes the set id and hash into the
`harness.control` event so every run is reproducible. Storage choice is open: SQLite (`eval/profiles.sqlite` already exists locally)
versus Mongo (cloud lane). It needs a decision before building.
