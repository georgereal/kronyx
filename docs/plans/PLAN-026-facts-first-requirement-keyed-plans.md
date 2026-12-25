# PLAN-026: Facts-first start and requirement-keyed plans for harness-driven models

The harness gathers the facts before the model's first turn. The model's first job is a plan in which every requirement has a completion check it can run. The harness accepts the plan only when every requirement is covered, and closes each requirement only when its own check passes.

## Scope: harness-driven, non-frontier models

This plan is for the models the harness drives: solar, nemotron, qwen, gpt-5-nano and similar non-frontier models, which run at `l0-supervised` and `l1-scaffolded`. For them the harness owns facts, plan validation and completion. It does not change `l2-guided` or `l3-autonomous`, where frontier models plan for themselves and the fixed overhead would cost more than it saves.

The tier matrix (`src/harness/control/matrix.ts`) decides who gets it, through a new control field (see Phase 4). No model names go into the loop.

## Why: nemotron adv-v6-r1 (2026-12-23)

Run: `results/ide-matrix/adv-nemotron-v6-r1/nvidia_nemotron-3.5-lightning/l1-scaffolded/`. The scenario is the ThreadEstimator multi-file report tool (8 numbered requirements). The run ended `completed` after 41 turns and about 1,574k input tokens. It did not do the work:

| Requirement | Outcome when run |
|---|---|
| Multiple inputs, routed by extension | met |
| Duplicates dropped, count on stderr | partly: dropped, nothing on stderr |
| Malformed size skipped, message on stderr | not met: `eta,not-a-size` printed as `0 B`, stderr empty |
| `--sort=size`, `--top=N` | met |
| `--format=csv` | met |
| Summary line | met |
| `mvn -q compile` and `mvn test` pass | met |
| JUnit tests for dedupe, sort, `--top`, malformed rows | not met: no such tests |

What went wrong, from the log:

1. **Four plans in 41 turns.** The investigation sketch (inv1, inv2) was replaced by t1/t2, then t3/t4, then t5/t6/t7. Each was retired stale. Most of the replanning was the model learning the project in turns, by reading what the harness could have read for it.
2. **No order.** All three p4 tasks had `dependsOn: []` and went `in_progress` within one millisecond (seq 139–143), so the tests task was open alongside the code it tests.
3. **No completion check per requirement.** Both tasks' acceptance was `mvn -q test`, which only proves the existing suite still passes. t7 put five requirements in one step that closed on a single `edit_file`. t5 ("Add JUnit tests for …") closed on a passing `mvn -q test` with no new test in the file.
4. **The requirements and the plan were two unrelated lists.** The harness extracted r1–r8 (`requirements.set`) but judged only r7, the one with a named command. Nothing linked a requirement to a task, so the board could go green with r2, r3 and r8 unmet.
5. **The model's closing summary was taken as the result.** Turn 41 says malformed rows and duplicate counts go to stderr. Neither is true; the model never ran a malformed input. The run completed because the board was green.
6. **The eval agreed.** `eval/postRun.ts` functional checks are regexes over the source (`/System\.err|stderr/`), so "malformed rows reported to stderr" passed on the word, not the behavior.

Each of these is a data or bookkeeping gap on our side, which AGENTS.md says to fix in what we send and what we check.

## Design

### 1. Facts first (before the first model call)

The harness collects the facts deterministically, before the model's first turn, within a byte cap. They go into the fixed prefix, so they are cached, and they replace the planner's investigation sketch for these tiers. The model may still read more; it no longer has to read to start.

The rule for what goes in: what the model would otherwise spend turns finding, and only what it cannot get right by guessing. Every item is measured (gathered by running or reading at start-up), never inferred.

#### What the initial facts contain

In this order:

1. **Requirements, numbered.** The request's items with ids (r1–r8), the check each one names, and protected files marked (`extractRequirements`). Every plan task refers back to these ids.
2. **Project guide.** `AGENTS.md`/`CLAUDE.md` if present (already injected, capped at about 8k). From `README.md`, only the build, run and usage sections. Other markdown only when the request names it.
3. **File list.** Source, test, build and data files with line counts. Build output, `node_modules`, `.git` and lock files are excluded, and large directories collapse past about 200 entries.
4. **Baseline check.** The harness runs the build and the tests once before the model starts and reports whether it compiles and which tests pass or fail today. Pre-existing failures are then known, and the harness has a real "before" to compare against.
5. **Core files.**
   - Files the request names, their direct in-project imports (one hop), and the entry point (`main`).
   - Protected files ("ExcelReader unchanged") in full, marked as not to be modified, so their API is known.
   - Whole while they fit, signatures past the cap.
6. **Build facts.** Language or JDK version, dependencies with versions, test framework (JUnit 4 or 5), and the plugins that matter (for example whether `exec:java` is available).
7. **Tests as structure.** Test files, test method names, helper signatures (for example an existing stdout-capture helper), where new tests go, and the package name, so `test` checks can name real files and tests.
8. **Input data.** For each data file the request or project mentions: the header, the first rows, and every row that fails the obvious parse (here `eta,not-a-size` and the duplicate `alpha`). Spreadsheets are read through a parser, never as bytes.
9. **Environment.** About 10–15 lines:
   - where the run happens: IDE on the user's machine, or the cloud sandbox (Linux);
   - OS and architecture;
   - shell (zsh, bash, PowerShell), which decides command syntax;
   - the absolute workspace path;
   - versions of the tools the build uses (java, mvn or gradle and whether `./mvnw` exists, node, python), from `--version`;
   - notable absences and differences: BSD `sed`/`grep`, no `timeout`, `python3` only, no display. Absences are where models guess wrong; this session's own commands failed on macOS `timeout` and `sed -i`;
   - network: whether dependency downloads work, or only the local `~/.m2`;
   - limits: command timeout, headless display (for example `QT_QPA_PLATFORM=offscreen`);
   - line endings and default encoding, mainly for Windows workspaces.

   Measured by running commands at start-up, not inferred from the host type (a Mac can have GNU tools installed). Refreshed when the environment changes, for example after `switch_environment`.

#### What stays out

- Library API documentation: on demand (`get_type_api`, symbol facts); most is never needed.
- Git history: only uncommitted changes, briefly, if any.
- `docs/` folders and other markdown the request does not name.
- Environment variable values (secrets), the full PATH, hardware details.
- Prior-run closeouts: recall brings them in as today.

#### Cost and currency

Items 1–4 and 6–9 are small (about 2–4k tokens for this scenario). Item 5, whole files, is the expensive part and is what the cap trims to signatures. The cap starts at about 12k tokens and is measured, not guessed (Phase 5). Facts must stay current: when a file changes, the workspace observer updates its copy, and a changed environment re-runs item 9.

### 2. The model's first job is the plan

The first model turn gets one instruction: write the plan as `task_replace`, one task per requirement or small group of requirements, each with:

- the requirement ids it covers (`covers: ["r3"]`);
- `dependsOn` edges, so tests come after the code they test;
- one or more **completion checks**, each one of:
  - `run`: a command plus what its output must show (`java … repos_dupes.csv` → stderr contains `not-a-size`, exit 0);
  - `test`: a named test that must exist in a named file and pass (`ThreadEstimatorTest#malformedRowIsSkipped`);
  - `build`: a build/test command that must pass (necessary, never sufficient alone for a behavior requirement).

The structure stays flat: tasks, steps and dependency edges. A deeper tree adds bookkeeping the model pays for on every turn. The fixes here are granularity, order and checks, not shape.

### 3. The harness validates the plan before accepting it

`task_replace` is refused, with the specific gap named, when:

- a requirement has no task covering it;
- a behavior requirement's only check is a `build` command;
- a `test` check names no test, or a `run` check names no expected output;
- a task's check refers to a file or command the facts show does not exist (after accounting for files the plan creates);
- test tasks do not depend on the tasks whose code they test.

Two refused plans, then the harness pauses with the gap as the question (the same `user.question` path as other decision points). A plan with no checks is never silently accepted.

### 4. Completion is the checks, not the board

- A requirement is met only when every one of its checks has passed after the latest source edit. `requirement.status` events record this; a source edit reopens it.
- A `run` check is run by the harness itself (it is a fact), with the output compared to the stated expectation. A `test` check needs the test present in the file (parsed, not grepped) and passing in the latest test run.
- A task closes when its covered requirements are met. A green `mvn test` alone closes nothing that covers a behavior requirement.
- `stopCheck` refuses a stop while any requirement is unmet, naming it in the request's words with its failing check output (the existing `finish.open-work` path; bounded by `maxRefusals`, then a pause, never `completed`).
- The model's closing summary is not evidence. When it claims a requirement the checks show unmet, the stop is refused with that contradiction.

Control: a new matrix field `control.planning.requirementChecks: "enforce" | "off"` — `enforce` at l0/l1, `off` at l2/l3. Facts-first uses `control.planning.factsFirst` the same way.

### 5. Eval checks that run the program

Replace the regex functional checks in `eval/scenarios.ts` with behavior checks that build and run the artifact on a fixture (including a malformed row and a duplicate) and assert stdout, stderr and the exit code. A post-run check also asserts that a `completed` run has every requirement `met` (a harness invariant once this plan's build id is in `FIXED_IN_BUILD`).

## Phases

1. **Eval truth first.** Behavior-based functional checks (section 5). Re-score v6-r1 and the recent solar/nemotron runs with them, so the baseline is honest before anything is changed.
   - *Done 2026-12-23.* `eval/javaProgram.ts` builds and runs the finished program; `advancedCsvChecks` (15 checks) and `csvInputChecks` (4) assert stdout, stderr and exit codes; `stop.completed-not-done` is an audit line; `npm run eval:reference` is the positive control (19/19 on the reference implementation).
   - Re-score of the 39 recorded CSV runs whose workspaces remain (the old regex verdicts are kept beside each as `postrun.json.regex-checks.json`):
     - csv-advanced, 28 runs: 8 do not compile. Of the 20 that do, 1 passes all 15 checks (solar v8-r1).
     - Under the regex checks, 11 of those 28 passed every check, including 3 that do not compile (nemotron v6-r1's regex verdict was all-pass; its saved copy was overwritten during development, so it is counted from the earlier audit).
     - 5 csv-advanced runs ended `completed`. Only solar v8-r1 did the work. solar v6-r1 does not compile, solar v7-r1 fails 12 of 15, solar v9-r1 fails 2, nemotron v6-r1 fails 6.
     - csv-input, 11 runs: 9 pass all 4 checks, and every completed run passes.
     - Most-failed checks among the 20 runs that build: summary line (12), real new tests (12), `--format=csv` (11), `mvn test` (11), input order (11), duplicate count on stderr (11).
2. **Requirement-keyed completion.** `covers`, the check kinds, requirement judgment from checks, the stop refusal (section 4). Step replay over recent recorded runs to confirm which completions become refusals.
   - *Implemented 2026-12-23.* `covers`/`checks` on tasks (`run`, `test`, `build`); `tools/completionChecks.ts` judges them; `check.result` events; `planning.requirementChecks` (enforce at l0/l1); all four task-close paths guarded; `requirementsStop` refuses then asks; Current state lists `rN [status]` from the first request; `informed.replan` asks for covers and checks; resume locks the list for runs recorded without one (no protected baseline then). Tests: `test/harness/requirementChecks.test.ts` (10), the matrix golden test, full suite green.
   - Differences from section 4:
     - A `run` check asserts output text and zero vs. non-zero exit; specific exit codes would need the verifier port to report them.
     - The closing-summary contradiction is not detected separately; the stop gate refuses regardless of the claim.
     - Model `task_update` to done is refused while covered requirements are not shown.
3. **Plan validation** (section 3), with adversarial scripted-model tests: a plan missing a requirement, build-only checks for behavior, tests ordered before code.
   - *Implemented 2026-12-23.* `planGaps` in `src/harness/planning/planChecks.ts`, run in `task_replace` before the board changes; two refusals, then the question; accepted with a stated note once asked. Tests in `test/harness/requirementChecks.test.ts` (plan validation block: each gap type, refuse-then-accept, ask-then-accept, pause without an in-loop answer). Step replay of nemotron v6-r1: plans at T1, T9, T13 refused, stop at T41 refused.
   - Differences from section 3:
     - A `run` check's command is not checked for existence; the program may only exist after the plan's writes.
     - The check that a `run` check names expected output is the schema's: `expect` must be non-empty. On top of that, the validator refuses an `expect` that only repeats the command's own arguments.
4. **Facts first** (section 1) behind `control.planning.factsFirst`, replacing the investigation sketch at l0/l1.
   - *Implemented 2026-12-23.*
     - `gatherInitialFacts` in `src/harness/tools/initialFacts.ts` reads the project locally; the `HarnessDeps.initialFacts` port overrides it.
     - `startWithFacts` in the loop runs the baseline through the verifier and logs one durable `run.facts` event. The projection swaps a core file's copy for a pointer once the file changes.
     - A `plan.first` note asks for the plan, and the board shows "no plan yet" until a `task_replace` lands. A run that changed files without a plan has its stop refused.
     - Tests: `test/harness/factsFirst.test.ts` (7) and the matrix golden test.
     - Dry run on the v7 task and fixture: the first request is about 3.9k message tokens. It holds the 4 CSVs' odd rows (`eta,not-a-size`, and alpha repeated across files), ExcelReader marked unchanged, BSD `sed`, and a 4s baseline that passes.
   - Differences from section 1:
     - Requirements are not repeated, since Current state lists them.
     - Spreadsheets are named but not parsed.
     - Uncommitted git changes are not listed.
     - Cloud hosts with no local workspace keep the planner sketch until a sandbox reader is injected.
     - The environment is not re-measured after `switch_environment`.
   - Found in the same audit and fixed: a qualified constructor call without `new` was classified as an unknown API (`packageUsedAsClass`; see AGENTS.md).
5. **Measure.** Live solar and nemotron on the advanced scenario, three runs each, against the v6-r1 baseline.

## Success measure

Measured per AGENTS.md: completed-correct tasks per token, not the gates.

- No `completed` run with an unmet requirement (harness invariant).
- Fewer plan versions per run (v6-r1: 4) and fewer turns before the first write.
- Cost per green outcome on the advanced scenario for solar and nemotron below the v6-r1 baseline (1,574k tokens, not green under the honest checks). If facts-first does not lower it, remove facts-first; interventions are guilty until proven cheap.

## Risks

- **Prefix size.** Facts are paid on every turn, at the cached rate. The cap and the measurement in Phase 5 decide the size; whole files give way to signatures past it.
- **Plans that pass validation but check the wrong thing.** A model can write a weak `run` check. Validation can reject only missing structure; the eval's behavior checks remain the independent measure.
- **Over-refusal.** A stop refused for a requirement the checks cannot judge (for example a wrong expected string) traps the run. Two refusals then the question to the user, never more.
- **Frontier leakage.** The controls must stay `off` at l2/l3; a golden test in `test/harness/controlMatrix.test.ts` covers it.
