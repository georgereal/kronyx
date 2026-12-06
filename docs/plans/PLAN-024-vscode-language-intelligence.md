# PLAN-024: VS Code language intelligence for small-model outcomes

First exploit VS Code’s language-server capabilities in real IDE sessions, then run evals through the normally installed extension in a real, job-triggered editor workspace so they exercise the same vscode API surface and the same `SessionController` orchestration as production IDE runs; vscode-free/cloud implementations come later, alongside harness-level loop-recovery/checkpointing and targeted planner/steering fixes for the measured small-model failures.

## Summary

The completion-honesty inversion is fixed; the remaining small-model failures are grounded-execution failures. Nemotron hallucinated Java/POI APIs until the artifact no longer compiled, nano created a helper without integrating it into production, Inkling churned on board structure, and solar regressed existing behavior. VS Code already exposes language-server intelligence that directly addresses part of this problem, and Kronyx already implements some of it in `src/ui/ideTools.ts` — but the measured ThreadEstimator evals did not expose any of those tools.

The first implementation phase should therefore be **VS Code API usage in the real IDE path**, not cloud infrastructure. Only after proving what is useful there do we extract the portable vscode-free contract, and that extraction is for cloud support later — not for evals.

## Architecture principle: same code, not a parallel implementation

The purpose of this work is to learn **what actually works when models run agentic coding through this tool** — so the eval path must not be a reconstruction or simulation of IDE behavior. It must execute the identical production code:

- the same `assembleToolSet` / `assembleHarnessRun` / `runHarness` functions production already shares with evals (`AGENTS.md`'s existing "IDE wiring" principle);
- the same `createIdeTools` function from `src/ui/ideTools.ts` — never a re-implementation or subset reimplementation of symbol/diagnostic/hover logic for evals;
- the same `vscode.languages`/`vscode.commands.executeCommand` providers a real session hits, which requires the eval process to actually be a VS Code extension host, not a Node script with a hand-built `RunnerHost`.

Concretely: `eval/ide.ts` (`runLiveIDE`) already reuses the shared assembly functions — that part already satisfies "same code." The gap is narrower than a new architecture: its `RunnerHost.tools` only returns `createFileTools(...)`, never `createIdeTools(...)`, because `eval/ide.ts` runs as a plain Node script where the `vscode` module does not exist. `vscode` is not an npm package — it only resolves inside a real running VS Code/Cursor/Windsurf extension host, with a workspace open and language extensions activated and indexed against it. A standalone LSP client cannot substitute for this: it is a **different capability surface** that would behave differently from whatever language extension and configuration the user's real editor actually has installed, and must never be presented as IDE parity.

**Chosen mechanism (not a stretch goal — this is the Phase 4 design):** rather than standing up a separate, automated, dev-mode extension-host test harness (`@vscode/test-electron`), drive the eval run through the **normally installed** Kronyx extension in a **real, normally opened** editor window, reusing `SessionController`'s own orchestration (`runOnHarness`) directly — so literally zero tool-assembly logic is duplicated a second time for evals. The open question this phase resolves is not "do we need a real workspace open" (yes — that's required for real symbol/diagnostic data) but "how do we trigger and collect a run without a human driving the UI," which Phase 4 answers with a job-file trigger (below).

## Repository plan placement

The working draft is this Devin plan file. Per the chosen workflow, once approved it should be copied into the repository as:

`docs/plans/PLAN-024-vscode-language-intelligence.md`

It is intentionally not there yet because planning mode forbids repository edits before approval.

## Current-state findings

### Existing VS Code-backed capability

`src/ui/ideTools.ts` already exposes:

- `get_diagnostics`
- `search_symbols`
- `get_file_structure`
- `get_symbol_context` — definition/references/implementations/type definition/declaration/hover
- `get_call_hierarchy`
- `rename_symbol`
- `code_action`
- `format_document`
- `get_selection_context`
- `post_edit_diagnostics`

These are included in real local sessions by `src/ui/sessionController.ts`.

Important defects:

- `code_action` says “apply” but only lists actions.
- `format_document` says it reformats but only returns proposed edits.
- `post_edit_diagnostics` forces the model to carry a before-snapshot manually.
- completions and signature help — the most direct anti-hallucination APIs — are missing.
- type hierarchy is missing.
- the tool surface is low-level and position-heavy, which weak models may not use correctly without steering.

### Eval gap

`eval/ide.ts` sets `ideTools: true`, but its host supplies only `createFileTools`. That flag is a policy/environment marker, not proof that IDE tools exist. Direct inspection of the committed eval logs showed zero language-intelligence tool usage in nano, Nemotron, Gemini, and Haiku.

Therefore the current eval matrix is a **no-language-intelligence baseline**. It cannot tell us whether symbol intelligence improves outcomes.

### VS Code capability assessment

High-value capabilities:

1. diagnostics/problems;
2. workspace/document symbols;
3. definition, references, implementations, type definitions, declarations;
4. hover;
5. completion items;
6. signature help;
7. code actions/quick fixes;
8. call hierarchy;
9. type hierarchy;
10. rename/workspace edits.

Secondary/deferred capabilities:

- semantic tokens, folding, document links, CodeLens, document highlights;
- Test Explorer integration;
- interactive debugging through DAP.

The Testing API is primarily a publishing API for test extensions, not a reliable public API for consuming other extensions’ test controllers. Shell test commands remain the authoritative verification surface.

DAP debugging is technically possible through `vscode.debug.startDebugging` and `customRequest`, but it is a later research spike, not a first-phase dependency.

## Failure-mode mapping

| measured failure | primary intervention |
|---|---|
| Nemotron invents `SXSSFWorkbook` and nonexistent POI APIs | completion, hover, signature help, diagnostics, quick fixes, API-grounding repair steering |
| nano writes `ExcelStreamingReader.java` but never integrates it | planner normalization + integration-progress steering; references/call hierarchy are supporting evidence |
| malformed `Deliverables` dependency topology | planner prompt/validation fix, not language intelligence |
| solar regresses original behavior | regression-first steering + stronger artifact oracle |
| Gemini semantic test coverage gap | scenario-specific artifact oracle |
| repeated compile loops | diagnostics + first-error repair context + minimal-edit enforcement |

Critical planner finding: `src/harness/core/loop.ts` currently tells the model to create a task literally titled `Deliverables` during informed replanning. Small models literalize this into a non-executable container and then make real implementation depend on it. That likely contributed to nano’s dependency starvation and must be fixed independently of language tooling.

## Phase 1 — Use VS Code API capabilities in real IDE sessions

Goal: make the production VS Code path genuinely exploit the language-server capabilities already available in the host.

Implementation steps:

1. Extend `src/ui/ideTools.ts` or split it into focused modules:
   - add completion access through `vscode.executeCompletionItemProvider`;
   - add signature help through `vscode.executeSignatureHelpProvider`;
   - add type hierarchy through `vscode.prepareTypeHierarchy`, `vscode.provideSupertypes`, and `vscode.provideSubtypes` where supported;
   - keep existing symbol/reference/hover/diagnostic/call-hierarchy tools.
2. Correct misleading existing behavior:
   - split or rename `code_action` so listing vs applying is explicit;
   - correct `format_document` semantics;
   - do not add mutation/apply behavior without permission and diff handling.
3. Add a higher-value composite repair/context query:
   - input: file plus 1-based line/column;
   - output: hover, completions, signature help, nearby diagnostics, and available quick fixes in one bounded result;
   - purpose: compiler-error repair without requiring the model to orchestrate several precise low-level calls.
4. Improve diagnostics flow:
   - the host should snapshot diagnostics around writes rather than requiring the model to pass a before-snapshot manually;
   - report new/resolved diagnostics after edits in a bounded form.
5. Update `devContext` in `src/ui/sessionController.ts` so the prompt accurately explains when to use symbols, completion, signature help, diagnostics, and quick fixes.
6. Instrument usage:
   - provider unavailable/timeout;
   - result counts and latency;
   - tool usage by model and scenario.

Validation:

- local extension typecheck/lint/tests;
- manual smoke in this repo for TypeScript;
- manual smoke in ThreadEstimator with a Java extension installed;
- verify behavior when no language server exists: explicit unavailable result, never fake empty success.

Files likely touched: `src/ui/ideTools.ts`, possible new `src/ui/ide/*` modules, `src/ui/sessionController.ts`, tests.

## Phase 2 — Artifact oracle and durable measurement

Goal: measure real outcomes before deciding whether language intelligence helped.

1. Add a named ThreadEstimator Excel-streaming eval scenario using the exact task text recovered from the committed logs.
2. Add independent artifact gates:
   - no production `new XSSFWorkbook` construction in `src/main`;
   - streaming/event/iterative implementation present;
   - compile green;
   - tests green;
   - original tests still pass;
   - numeric formula behavior correct;
   - string formula behavior correct;
   - multi-row input covered;
   - position-independent headers covered;
   - output-format parity probe passes.
3. Preserve eval artifact evidence in the gitignored results directory for this named scenario:
   - relevant production/test source snapshots or hashes;
   - exact probe outputs;
   - language-intel mode and language-server startup state.
4. Artifact capture should be scenario-scoped/opt-in because real-workspace evals can contain sensitive code. Do not broadly copy arbitrary custom repositories.
5. Record the committed 2026-12-05 matrix as the no-language-intelligence baseline.

Files likely touched: `eval/scenarios.ts`, `eval/cli.ts`, `eval/ide.ts`, `eval/engine.ts`, eval fixtures/tests.

## Phase 3 — Extract the portable vscode-free language-intelligence contract

Goal: after the useful VS Code surface is proven, extract it without letting `vscode` leak into backend-bundled code.

1. Define plain serializable types and provider operations in vscode-free code:
   - diagnostics;
   - workspace/document symbols;
   - symbol context;
   - completions;
   - signature help;
   - code actions;
   - call/type hierarchy;
   - optional rename/workspace edit contract for later.
2. Positions exposed to models remain 1-based; adapters translate internally.
3. Refactor the VS Code implementation behind the contract rather than maintaining two divergent tool behaviors.
4. Keep boundary enforcement clean: no `vscode` import in `src/agent`, `src/tools`, `src/harness`, `src/sandbox`, or backend-bundled files.
5. Classify read tools consistently in:
   - `src/agent/toolSet.ts`;
   - `src/harness/defaults/steering.ts`;
   - `src/harness/tools/readCache.ts`.

This phase is not cloud implementation. It is the extraction seam that makes eval/cloud implementations possible without duplicating model-facing behavior.

## Phase 4 — Real-editor eval runner via job-file trigger (hybrid: literal `SessionController` reuse, scriptable)

Goal: evals get real `vscode`-backed language intelligence — which requires an actually opened, indexed workspace in a real editor — without building a separate automated dev-mode extension-host test harness, and without requiring a human to drive the UI per run.

This is not about user-level interaction; it's about where real symbol/diagnostic data can come from at all. `vscode.languages`/command-backed providers only exist inside a real running extension host with a workspace open and extensions activated against it. The design question Phase 4 answers is purely mechanical: how an eval driver triggers and collects that run programmatically.

**Design:**

1. Kronyx (the **normally installed** extension — not a `--extensionDevelopmentPath` dev-mode load) gains a small eval-job trigger: on activation, it checks the opened workspace for a job descriptor (e.g. `.kronyx/eval-job.json`: task text, scenario id, provider/model settings, results path). If present, it runs that job.
2. Running the job means literally invoking `SessionController`'s own orchestration (`runOnHarness`, or a thin eval-mode variant of it) — the same `createIdeTools`, `assembleToolSet`, `assembleHarnessRun`, `composeHarnessUserContext`, `runHarness` call chain a real user session makes. Approvals auto-allow (recorded, same pattern `eval/ide.ts` already uses); no tool-assembly or language-intelligence logic is reimplemented anywhere in this path.
3. On completion, the job writes its session log/analysis/artifacts to the results path (outside the workspace) and signals done (e.g. write a `.kronyx/eval-done.json` sentinel, or close the window via `workbench.action.closeWindow`).
4. A driver script orchestrates the loop across models/scenarios: prepare the temp workspace + job file, launch the editor via its normal CLI (`code <path>` or the Cursor/Windsurf equivalent) pointed at that workspace, wait for the done sentinel/result file, then close/kill the process and move to the next job. No new test-automation dependency, no dev-mode activation quirks — it is the same install real users have.
5. The first milestone is a smoke spike, not a full matrix:
   - trivial Java fixture workspace + job file;
   - confirm the Java extension activates and indexes before the harness run starts (wait/poll on a readiness signal, e.g. a successful `get_diagnostics`/`search_symbols` probe, not a fixed timer);
   - confirm `get_diagnostics`, `search_symbols`, `get_file_structure`, hover/completion/signature help return real language-server data through the unmodified `createIdeTools` functions;
   - confirm the job completes, writes results, and the window closes/exits cleanly with no leaked processes.
6. Then run the ThreadEstimator temp copy as the opened workspace. A temp copy outside an indexed workspace cannot be assumed to have project-correct Java indexing/classpath — the driver must confirm indexing readiness before starting the harness run, not just wait a fixed duration.
7. Keep the existing Node eval path (`eval/ide.ts` as-is) for scenarios that don't need language intelligence — it remains the fast, no-editor-needed path, and becomes the explicit "no language intelligence" condition for A/B comparison once the job-triggered path exists, not a stand-in for it.
8. Electron-based editors need a display even for this approach (same constraint a headless `@vscode/test-electron` setup would have) — if fully unattended/CI execution without any display is required later, that's a separate infrastructure problem, not a reason to avoid this design now.
9. Cloud support is deliberately later and architecturally separate: cloud sandboxes cannot run a local editor instance at all, so a future cloud implementation needs its own remote language-intelligence bridge and must never be presented as equivalent to the IDE/eval behavior measured here.

**Deferred scale-up (only if needed):** if the job-file approach proves too slow, flaky, or insufficiently parallelizable for the full multi-model matrix, revisit a `@vscode/test-electron`-based automated extension host then — with the job-file-triggered path already proven, that would be a transport change (how the host process is launched/managed), not a redesign of what runs inside it.

## Phase 5 — Planner and steering improvements

### 5.1 Fix informed replanning

Remove the instruction to create a literal `Deliverables` container task. For simple implementation asks, steer toward a flat executable board:

1. modify production target/integration point;
2. add/update tests;
3. run compile/tests;
4. repair failures.

Requirements should become acceptance checks or verification steps, not dependency-blocking non-executable containers.

### 5.2 Board validation/normalization

Add validation for replacement boards:

- reject or repair implementation work depending on a non-executable requirements/deliverables container;
- detect dependency edges that invert simple linear implementation order;
- detect dependency tasks with no executable steps;
- preserve genuine dependencies for real multi-part work.

Prefer shared validation first; add model-specific planner overrides only if measurements prove shared validation insufficient.

### 5.3 API-grounding repair steering

On compiler/type errors such as `cannot find symbol`, missing method, wrong constructor, or missing package:

- parse the first error location where possible;
- direct the next action at that exact file/line/column;
- require use of completion/hover/signature/code-action context before inventing another external API shape;
- enforce more strictly only for measured offenders such as Nemotron.

### 5.4 Integration-progress steering

Detect helper-only progress:

- a helper implementation exists;
- the production integration point remains unchanged;
- the helper has no production references.

Steer the next write toward the production integration point. Use references/symbol intelligence when available, file/step evidence otherwise.

### 5.5 Regression-first steering

When verification passes and then fails after writes:

- frame it as a behavioral regression;
- require restoring externally visible behavior before further migration polish;
- keep first-error/minimal-edit discipline.

## Phase 6 — Loop recovery, checkpointing, and drift observability

Goal: give models that veer off path a bounded recovery mechanism instead of an open-ended spiral, independent of whether language intelligence was available. Evidence: Nemotron burned 150 turns never recovering from its own hallucinated rewrite; solar overwrote a passing file with hallucinated internals and never returned to green; nano accumulated writes with **zero** `verifier.result` events in the whole run; Inkling ignored three steering interventions and kept re-reading.

This phase is mostly harness-only and does not depend on Phases 1–4 — it can be sequenced in parallel with or even before the language-intelligence work, since it targets "no recovery mechanism" and "no error-trend awareness" rather than missing context.

### 6.1 Automatic verification checkpointing + rollback

- Snapshot touched files (or a lightweight git stash/ref) whenever a command-acceptance verdict passes for a task.
- After N consecutive failed verification attempts with no net improvement (see 6.2), offer — or for profiles that demonstrate the destructive-rewrite pattern, force — restoring the last green checkpoint and reapplying only the specific needed diff, instead of another freeform rewrite.
- Bounds the Nemotron/solar failure shape to a recoverable event instead of a run-length write-off.

### 6.2 Error-trend-aware escalation

- Track the compiler/test error **set** (not just the count) across verification attempts within a task.
- Same errors recurring across attempts → the repair isn't engaging the actual cause → escalate to "smallest possible edit against the first named error only."
- Error set growing → the model is making it worse → trigger the checkpoint rollback in 6.1 rather than permitting another full rewrite.
- Stricter and more measurable than today's `implementation.verify-before-reconstruction`, which fires on re-read count rather than on whether the repair is converging.

### 6.3 Generalize solar's rewrite-checkpoint / shrinking-overwrite rules

- `solar.full-rewrite-checkpoint` and `solar.shrinking-overwrite` (`src/harness/behaviors/solarSteering.ts`) are failure-mode-general, not solar-specific — Nemotron's catastrophe was also a full-file hallucinated rewrite of previously-read code.
- Promote a shared (lighter-weight, `notes`-level by default) version into `src/harness/defaults/steering.ts`, reserving `enforce` for profiles that measurably exhibit destructive rewrites — the same per-profile enforcement model already used for `negativeEvidenceLevel`.

### 6.4 Verification-starvation gate

- Nano's entire run had zero harness `verifier.result` events; every "pass" in its narrative was an ad hoc `mvn` invocation never routed through acceptance.
- Once a task accumulates more than K write/run calls without its own acceptance command having executed through the verifier, block further mutation of that task's files with a note forcing an actual acceptance run first.
- Targets "endless editing, never verifying" independent of planner topology.

### 6.5 Divergence-to-plan reconciliation / divergence cap

- Nano opened 7 divergence episodes that did all the real implementation work while the plan's own steps starved and then cascade-blocked.
- When a divergence episode's calls plausibly match an open step's target (same file/artifact) but fail strict signal match, surface this explicitly ("this looks like it does step s1 — close it with task_step_update, or correct the signal") instead of letting divergence silently absorb the work indefinitely.
- Cap concurrent/cumulative divergence episodes per run; beyond the cap, force a replan before further off-plan writes are allowed.

### 6.6 Harder circuit breaker on ignored steering

- Inkling ignored three steering interventions in one run and kept re-reading.
- After repeated notes on the same rule with no behavioral change across turns, escalate the consequence beyond denying the identical call — force a different category of action entirely (write, `ask_user`, or `task_replace`) before anything else is accepted.

### 6.7 Live drift observability

- Surface error-trend (6.2), divergence count (6.5), and checkpoint events (6.1) live in the harness report/dashboard (`src/harness/report/report.ts`, the vscode harness panel, and the web dashboard run page) rather than leaving them discoverable only by grepping `session.jsonl` after the fact.
- Lets a user watching a real run see "this is spiraling" well before a turn cap is hit.

### 6.8 Verified-symbol cache (depends on Phase 1/4 language intelligence)

- Once a completion/hover/`get_symbol_context` call confirms a class/method exists, record it for the run.
- If the model then writes code referencing an external symbol never confirmed via a language-intel call or a successful compile, steer toward checking it first — makes the Phase 5.3 API-grounding rule enforceable rather than purely advisory.
- Unlike 6.1–6.7, this item is blocked on the language-intelligence tools existing, so it should land after Phase 1 (and ideally Phase 4 for eval measurement).

Files likely touched: `src/harness/core/loop.ts`, `src/harness/core/taskLedger.ts`, `src/harness/defaults/steering.ts`, `src/harness/behaviors/solarSteering.ts` (generalization split), `src/harness/behaviors/profiles.ts`, `src/harness/report/report.ts`, vscode harness panel (`media/harness.js`/`.css`), web dashboard run page, tests under `test/harness/`.

## Phase 7 — Validation matrix

Initial A/B matrix against the committed no-language-intelligence baseline:

| model | baseline role | validation purpose |
|---|---|---|
| `openai/gpt-5-nano` | integration failure | does planner normalization + intelligence produce production integration? |
| `nvidia/nemotron-3.5-lightning` | API hallucination catastrophe | do completion/diagnostics/API steering reduce hallucinated symbols and compile loops? |
| `anthropic/claude-haiku-5.5` | strong positive control | no regression in quality, turns, or autonomy |
| `google/gemini-3.5-flash-lite` | fast positive control | no regression; semantic coverage measured honestly |

Secondary after the first matrix:

- `thinkingmachines/inkling-2-mini` for board churn;
- `upstage/solar-mini-4-5` for regression-first behavior.

Compare:

- artifact oracle pass/fail first;
- compile-error count and persistence;
- hallucinated/unresolved external symbols;
- helper-only integration failure;
- harness invariants and completion honesty;
- turns, input tokens, growth ratio, wall time;
- divergence episodes and board churn;
- language-tool usage, latency, hit rate, unavailable-provider count;
- steering notes/refusals by rule;
- checkpoint/rollback events and whether a rollback preceded eventual convergence (Phase 6.1);
- error-set trend across verification attempts, recurring vs. growing (Phase 6.2);
- divergence episode count and whether reconciliation fired (Phase 6.5);
- count of circuit-breaker escalations beyond repeated notes (Phase 6.6).

Success does not require every small model to converge. Success is measurable improvement in the targeted failure mode without weakening honesty or harming strong-model runs.

Because Phase 6 (6.1–6.7) is independent of the language-intelligence work, it can be measured on its own A/B pass against the same committed baseline before Phases 1–4 land, using the same nano/Nemotron/Haiku/Gemini models — this isolates "did bounded recovery help" from "did symbols help."

## Deferred work

Explicitly out of the first slice:

- cloud language intelligence;
- any standalone-LSP simulation presented as eval/IDE parity (a standalone LSP client may still be built later, but strictly as a separate, honestly-labeled cloud capability, never as a substitute for the real-editor job-triggered evals);
- `@vscode/test-electron`-based automated extension-host eval runner — only revisit if the job-file-triggered real-editor path (Phase 4) proves insufficiently fast/reliable/parallelizable for the full model matrix;
- interactive DAP debugging;
- Test Explorer consumption;
- semantic tokens/folding/document links/CodeLens as model-facing tools;
- apply-style LSP quick fixes beyond carefully controlled rename/refactor flows.

## Verification

1. `npm run check` fully green before live evals.
2. Unit tests for:
   - tool schema/classification;
   - 1-based/0-based position conversion;
   - diagnostics diffing;
   - planner validation;
   - new steering rules.
3. Code-identity check: the job-triggered eval path invokes `SessionController`'s real orchestration (`runOnHarness` or a thin eval-mode variant) rather than reconstructing tool assembly a second time — assert this via a test or lint rule (e.g. forbid a second definition of symbol/diagnostic/hover tool logic under `eval/`), so the eval path cannot silently drift into a reimplementation.
4. Smoke tests:
   - TypeScript symbols/diagnostics/completions in Kronyx itself, run via a job file in a normally-installed, normally-launched editor instance;
   - the Java extension activating and returning real diagnostics/symbols on a trivial Maven fixture opened the same way;
   - the ThreadEstimator temp copy opened as the job-triggered workspace, confirming indexing readiness (via a real provider probe, not a timer) before the harness run starts;
   - clean process exit/window close with no leaked editor processes across a multi-job loop.
5. Live A/B evals (job-triggered real-editor path vs. no-language-intelligence Node path) with independent artifact inspection.
6. Boundary verification: no `vscode` import enters vscode-free/backend-bundled modules (`src/agent`, `src/tools`, `src/harness`, `src/sandbox`, backend-bundled code) — `scripts/check-boundaries.mjs` must keep passing even though the new eval-job trigger inside the extension itself legitimately imports `vscode`.

## Recommended execution order

1. **5.1** — fix the `Deliverables` replan prompt (trivial, root-cause-diagnosed, independent of everything else).
2. **Phase 2** — artifact oracle + durable eval evidence (cheap; needed to measure every later step honestly).
3. **Phase 6.1–6.7** — checkpointing, error-trend escalation, generalized rewrite-checkpoint, verification-starvation gate, divergence reconciliation, circuit breaker, drift observability (harness-only, no new infra, targets the worst measured failures; can be A/B'd immediately on the existing Node eval path against the committed baseline).
4. **5.2** — board validation/normalization.
5. **Phase 1** — VS Code API capability expansion in real IDE sessions (production value now, and the capability surface Phase 4 will exercise).
6. **Phase 4** — job-file-triggered real-editor eval runner (hybrid design), validated first via the Java smoke spike, then on the ThreadEstimator workspace.
7. **5.3 / 5.4 / 6.8** — API-grounding, integration-progress, and verified-symbol-cache steering (depend on Phase 1/4 language intelligence existing).
8. **Phase 3** — vscode-free contract extraction, cloud-scoped only.
9. **5.5** — regression-first steering.
10. **Phase 7** — run the nano/Nemotron/Haiku/Gemini A/B matrix (ideally incrementally after step 3 and again after step 6, isolating "did bounded recovery help" from "did symbols help"), then Inkling/Solar; only then decide whether any rule needs further profile-specific hardening.
