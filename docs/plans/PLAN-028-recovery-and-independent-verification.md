# PLAN-028 — Accurate recovery guidance and independent verification

**Active work tracker · 2026-12-29**

[PLAN-027](PLAN-027-coding-workflows-and-verification.md) retains implementation history and the live evidence through adv-focus-r20. This file owns all remaining work. Finish coding workflow validation before expanding verification across domains.

**Next action** — Review the final two authorized r23 attempts and score all four sessions. Cache behavior stays unchanged by user decision. Independent verification remains opt-in through trusted host fixtures.

| ID | Work | State | Exit evidence |
| --- | --- | --- | --- |
| R1 | Java type guidance | Complete locally | Correct or abstaining advice, compiled fixture |
| R2 | Partial edits (027 A2) | Complete locally | Applied changes preserved through retry and resume |
| R3 | Focus, shared work and sequencing | Complete locally | Current request agrees with requirement and source |
| R4 | Repeated work and check scheduling | Complete locally | Measured avoidable turns and executions |
| A3 | Conditional coverage from 027 | Complete locally | Both branches proved or gap stays visible |
| A4 | Live validation from 027, including A2/A3 | r21 paused, follow-ups underway | Comparable independent verdicts and cost |
| A1 | Caching decision and measurement from 027 | Current behavior retained by user | Isolated comparison if approved |
| B1 | Evidence and unsupported expectations | Complete locally, opt-in | Mixed evidence, missing evidence and resume |
| B2 | Behavioral invariants | Local controls passed | Positive and negative controls |
| B3 | API verification | Local controls passed | Status, schema and state mutations |
| B4 | Browser verification | Chrome and DOM controls passed | Interaction and persistence mutations |
| B5 | Database verification | SQLite controls passed | Row, transaction and constraint mutations |
| B6 | Cross-domain rollout | Local runner controls passed, rollout held | IDE and worker parity, false completions and cost |

## R. Recovery in the actual next request

Use results/ide-matrix for the run IDs below. The rolling runs-to-send.zip now contains r20 alone. The original eight logs were replayed separately. Record run, turn, event sequence, source revision and build. Compare the logged model.request with a fresh projection from events strictly before that request. Check source, tool results, board, final instruction and offered tools together. Add small sanitized fixtures to the existing test suites. Make each replay assertion fail on the faulty example and pass on a valid control. Report missing evidence separately from passes.

### R1. Resolve conflicting Java facts first

- [x] Solar csv-adv-r18 T43–44 (seq 658, 664) recommends ThreadEstimator.Row for sheet.createRow despite private access. T46 (686) still recommends it alongside javac's incompatible POI return type. In src/languages/java/compileHints.ts check accessible candidates against the full diagnostic batch and available receiver signatures before suggesting a replacement. Suppress contradicted repairs in both advice and automatic fixes. Avoid widening production visibility to resolve an unrelated name collision.
- [x] Prove the fixture compiles with org.apache.poi.ss.usermodel.Row. Cover a genuinely accessible nested type, unknown receiver, ambiguous imports and contradictory diagnostics. When uncertain quote the observed failure. Check the final request in test/harness/compileHints.test.ts or a scripted loop. Keep independent errors such as the subsequent stream conversion failure open.

### R2. Recover only the rejected part

- [x] Solar csv-adv-r18 seq 669 applied edits 1 and 2 of 3. T45 (680) described total failure. Trace src/tools/fileTools.ts through normalization and src/context/adapters/harnessProjection.ts. Carry applied and rejected edit identities, report partial success, invalidate stale copies and render the rejected region from the post-edit file. Use the same decision for Next and tool selection.
- [x] Exercise zero, partial and full application, line shifts, intervening writes, restart and denied approval. Confirm an already applied change is never replayed, earlier refusal text expires and range reuse still requires an eligible unchanged snapshot. Verify the resulting file and request in test/harness/rangeRetry.test.ts and the edit replay cases.

### R3. Ground the current task in the program

- [x] Inspect Solar csv-adv-r19 T12–15. Compare the Row.java target with the actual reader, merge and entry-point call sites. Name a file only when current evidence supports it. Test a correctly targeted task and an ambiguous one.
- [x] Review adv-focus-r19 restores (327, 478, 615) against r20. Restore removal already shipped in the tested r20 build. Preserve edits through task changes and resume. Assert current pins, diagnostics and board match disk, a broken build stays in focus and dependent work sees the shared data requirements.
- [x] Audit r20 T2 and T12–21. Keep default input order visible alongside optional sorting when the shared implementation is requested. On a mismatch show the relevant requirement and a verified sort site if known. Test default and explicit sort modes together.
- [x] Audit r20 T4–11 for an unused report class. Check reachability from the actual entry point before advising integration. Test a delegated call and unknown dispatch. Measure how often plans supply a usable shared signature and whether the existing check fires. A prose plan supplies no signature evidence.
- [x] Review stalled tasks against the accepted-plan lock. Compare a narrow correction on proven plan conflict with keeping the plan. Preserve met requirements. The 027 scan found only one wrong return type in 19 runs. Leave automatic signature changes deferred unless new evidence justifies them.

### R4. Price repeated work

- [x] Reconstruct r20 T44 from the latest focus transition. Count only applicable edit rounds for that task and check (two reported in the log review versus seven in Next). Cover reactivation, resume and changed checks.
- [x] Classify r20's eight board-only turns (~181k input). Test hiding only redundant actions when the harness owns bookkeeping. Preserve meaningful evidence updates and legitimate replanning. Measure displacement to other calls.
- [x] Audit r19 duplicate executions and eight self-compiling results during failed builds. Share equivalent fresh executions while judging each assertion separately. Preserve necessary independent builds, explicit reruns and invalidation after source, fixture or environment changes. Retain the r18 build-before-check regression in test/harness/checkOrder.test.ts.
- [x] Trace Solar r19's oversized edit result and unchanged rereads. Test bounded current excerpts with full log recovery. Investigate the older r13 edit replay miss separately. The archive's 493/493 and the later seven-run 580/581 use different case sets.

## A3. Conditional coverage

- [x] Use existing project inputs or trusted tests for each explicit branch. For r17 requirement 3 verify exit 0 with printed rows and 2 with none. When the second input is absent, mark that branch unproved and follow B1's evidence-gap decision. Keep independent eval fixtures separate. Do not recreate the removed temporary input. Include a missing-status control and a non-Java case.

## A4. Price the changes

- [ ] Run targeted tests, replay and the repository checks. Record build provenance and any baseline misses. Verify final instructions against current sources. A replay alone cannot establish completion.
- [ ] In live runs track A2 corrected retries, reuse_call_id eligibility, actual use, approvals and rereads. Track A3 generated-test compilation, process isolation and assertion outcomes. Record unexercised paths explicitly. Check shared signature use, board-only turns, duplicate checks and preservation of edits. Keep A1 fixed.
- [ ] Compare the first divergence with r20 and inspect the exact request before repeating. Separate historical Solar r19 (1,973,479 input) from the 1M cohort. The archive's six advanced attempts consumed 7,066,367 input tokens for one functional completion across different builds and budgets. This is descriptive only.

Use the same fixture revision, provider settings, L0 supervision and 1,000,000 input-token ceiling. Start with one fresh Nemotron run, inspect the exact model.request at the first divergence, and repeat with fresh matrix IDs on Nemotron and Solar. Run sequentially. Keep results from materially different builds or ceilings separate. Use the next free matrix ID to avoid skipping an existing cell.

```sh
KRONYX_IDE_CLI_ARGS="--extensionDevelopmentPath=$PWD --user-data-dir=$PWD/.devhost/user-data --extensions-dir=$PWD/.devhost/extensions" \
  node scripts/eval-ide-matrix.mjs --scenario=threadestimator-csv-advanced \
  --matrix="${MATRIX_ID:?Set a fresh matrix ID}" --cells=nvidia/nemotron-3.5-lightning:l0-supervised --token-ceiling=1000000
```

For each run record build hash, plan revisions, first write, successful and refused edits, unchanged rereads, budget, actual input/output, cached input, wall time, reported dollars, board outcome and independent failures. A correct completion requires the independent checks to pass. Report harness gates separately. Divide total cost of all attempts by correct completions. With zero correct completions report the spend and zero successes. Do not infer savings from gate counts, a higher ceiling or a single run. Retain steering only when it pays for itself.

## A1. Separate caching decision

- [x] Discuss the options before enabling any additional compaction. Keep the offline prototype disconnected meanwhile. If approved, compare actual input, cached input, unchanged rereads, repeated edits and recovery calls separately from A4. Narrow or drop reductions that cause repeat work.

| Approach | Benefit | Cost to measure |
| --- | --- | --- |
| Keep the current age-based chunks and existing whole-file reductions | Stable history between chunk boundaries, full recent attempts | Repeated large arguments consume window space and the input budget, even when cached |
| Shorten a superseded edit immediately | Largest early reduction on edit-heavy runs | Rewrites an earlier message and can invalidate the reusable prefix from that point |
| Shorten in batches at an existing chunk boundary or under pressure | Keeps the prefix stable between transitions and limits repeated rewrites | Some extra replay until the boundary, potentially less room for diagnostics |

After discussion, the proposed experiment would compare the unchanged baseline with the batched option first. Preserve current file facts, requirements, recent failed attempts, tool-call pairing and exact log recovery. Estimate cost using provider-reported cached and uncached input, cache writes where billed, output and wall time. Count rereads and lost corrections. Measure the full wire including tool schema changes during retries. A reusable message prefix is an estimate, not a cache hit. In the earlier immediate-reduction replay the Nemotron reusable count fell from 285.9k to 236.4k even as the percentage rose. Solar fell from 719.6k to 682.9k.

## B. Independent verification across domains

### B1. Evidence and unsupported expectations

Keep requirement extraction, task ownership, freshness and completion in the shared kernel. Extend src/harness/verification with typed contracts and provider selection. Providers receive a requirement, a scoped target, a declared check and authorized host capabilities. Return an observation with expected and actual values, evidence source, scope, revision, verdict and bounded diagnostic. The kernel emits durable events and projects the same verdict on resume. Keep credentials, raw database rows, and full response bodies out of model context.

| Evidence situation | Harness decision |
| --- | --- |
| Explicit user requirement or independent contract fails | Keep unmet. Show the first relevant difference and its source. |
| Model-proposed literal conflicts with independent evidence | Replace the unsupported assertion with the supported one, retain the reason and rerun. |
| Unconfirmed extra assertion, all required behavior independently proved | Record it as advisory, show the evidence covering that behavior and allow closure. |
| Sole evidence is a proposal, a matching string in the prompt, or the implementation's own output | Keep open. Seek an independent fixture, existing trusted test, schema or invariant. |
| Required behavior is ambiguous or no independent evidence exists | Stop repeated edits for that evidence gap. Ask one specific question through user.question, preserve verified progress and resume on the answer. An unattended run reports unresolved evidence. |
| Provider unavailable, refused, stale, timed out or missing setup | Record the reason and keep open. Do not infer a product defect or a pass. |

Track evidence per requirement, assertion, invocation and input revision. Do not let a passing generic build discharge a behavioral obligation. A plan cannot label its own assertions trusted. Distinguish existing independent tests from tests added or modified by the same run. Invalidate results after relevant edits, fixture changes, environment switches and target changes. Test mixed supported and unsupported literals, two checks sharing one command, durable resume, and no repeat question without new evidence.

### B2–B5. Provider delivery order

Start with one provider at a time behind the shared interface. Discover project-native tooling and fixtures first. Use only authorized execution and approved targets. Each provider needs a positive fixture, a deliberately broken fixture and an unavailable-capability test.

| ID | Inputs and observation | Negative control |
| --- | --- | --- |
| B2 | Independently specified invariants over structured values, counts, ordering, uniqueness, limits, round trips and idempotence. Require an explicit basis for each invariant. | A duplicate with the correct total, wrong order, changed JSON type or a second application that changes state |
| B3 | Approved test client or local fixture, method, route, schema and independent expected effects. Check status, headers, typed body and state when required. | Correct body with wrong status, missing field, or success response without persistence |
| B4 | Existing browser runner in an isolated test session. Follow the requested interaction and observe accessible UI state, navigation and persistence after reload. | Visible control with no effect, wrong destination or state lost on reload |
| B5 | Disposable test database or isolated transaction using the project's migrations and seed data. Compare typed rows, constraints and before/after effects. Verify cleanup. | Correct row count with wrong values, missing rollback or an invalid write accepted |

### B6. Release criteria

Run independent fixtures through the IDE and worker with the same evidence rules. Include a combined browser → API → database flow where a visible success masks failed persistence. Positive controls must pass, mutations must fail for the intended reason, and missing capabilities must remain open. Check redaction, cleanup, replay fidelity and absence of false completions. Compare cost per verified outcome with the existing harness before enabling a provider more broadly.

## Evidence log

Update the tracker and next action with each result. Include exact run IDs, build, failures and untested paths.

- 2026-12-28 — Transferred open work from PLAN-027. R1 and R2 are recorded wire defects. R3 and R4 require current-build validation. No new live run for this handoff.
- 2026-12-28 — Local working tree on b77eca8. Solar csv-adv-r18 R1 and R2 both reproduced in failing tests before the fixes. R1 now checks package, nesting, visibility, conflicting diagnostics and direct method assignments. Unknown receiver signatures cause the nested suggestion to be withheld. The POI 5.2.5 fixture compiled with javac. Recomputing hints for seq 655/677 from the logged source echoes with a supplied POI Row class index gave the POI import at T43, T44 and T46. The scripted loop in compileHints.test.ts also keeps the separate conversion failure visible. Historical compile.hints events remain unchanged.
- 2026-12-28 — R2 uses the existing per-edit reports and final file echo. Solar T45 replay names applied edits 1 and 2, retries only 3 and shows post-edit lines 71–80. No whole-file rewrite for this partial hit. Tests cover shifted lines, replay and later writes alongside the file tool, working file and approval suites. Without a trustworthy region no numbered repair is inferred.
- 2026-12-28 — R3 r20 T2 replay now carries r4's default rule. T13 shows ThreadEstimatorReport.java line 218 as the unique observed sort call. Explicit sort checks and ambiguous sites have negative controls. This identifies a location, without claiming it executed. R4 T44 replay reproduced seven rounds before the change. Focus transitions now bound the check history used for escalation, preserving the underlying evidence. T44 now addresses the option parsed as a path. A parked-task regression covers reactivation and serialized state.
- 2026-12-28 — [Original eight logs](../../results/replay-score/plan028-original-eight/report.md) passed 493/493 and [r20](../../results/replay-score/plan028-recovery/report.md) passed 70/70. The full suite before the order change passed 296 files in the sandbox. The debugger and network suites passed separately with local connections allowed. After the order change 198 focused tests passed, then the expanded compileHints suite passed 11/11. Both type checks, extension and backend builds, boundaries and diff checks passed. Lint retained two existing shim warnings. No new paid run, completion or cost claim.

### 2026-12-29 — R3, R4 and A4

- Solar csv-adv-r19 T12–15 inherited Row.java from the first step of a combined plan. ThreadEstimator and InputReader held the processing logic. Split steps now retain a uniquely named target or the verified program file for main. Ambiguous work keeps a pathless write signal. Entry-point advice is limited to a current complete source and demonstrably unused arguments. Replaying r20 T5 shows the unused args in ThreadEstimator.java. Delegation and reflective dispatch have negative controls.
- The r19 restore events (327, 478, 615) are absent from r20. Tests exercise preserved files, the broken-build task, parked-task resumption and the projected board. Retain the plan lock on a complete board. The only wrong shared return in the prior 19-run scan corrected itself. No signature rewrite is justified by that sample.
- R20 T5, 22, 34 attempted existing steps. T9, 18, 19, 26 were redundant or invalid transitions. T14 marked a step failed. The r21 filter still offered step tools because later test/build tasks lacked signals. The follow-up tests the active task alone. Evidence updates stay available when that task needs manual evidence.
- R19's stale due list could execute the active check again. Refresh it after active checks, share raw results only within the current pass, and emit a separate verdict per check. A failed default Maven production compilation suppresses that same setup. Test-source failures and different build invocations remain independent.
- Solar T39 seq 811 was 61,159 characters with four intermediate copies plus the final echo. Existing editFailures already removes those duplicates before logging, covered by fileTools.test.ts. The final copy is recoverable. The [r13 replay](../../results/replay-score/plan028-r13/report.md) now passes 96/96. Seq 451 had two returns in different scopes (switch default and method fallback). The scorer now excludes that structure and still rejects repeated returns in one scope.
- [r21](../../results/ide-matrix/adv-focus-r21/matrix.md), run 72db64a9-dd59-4aac-991f-188653d83efd, bundle a17a10f339ac7fff. Nemotron L0 paused at 1,001,289 input, 16,814 output, 49 turns and 28/36 gates. First-write target at T2 was ThreadEstimator.java. T10 (seq 127) treated “New main() method” as a shared return signature and said main was unused. T16–30 repeated introductory instructions despite a current diagnostic. 23 repeated turns cost 496,679 input. Exclude main and prose signatures. After a run, surface the specific failing check. T17 replay now names the missing malformed-row diagnostic. Seq 343 kept exit 2 open. Zero correct outcomes. Concurrent local tests affected wall time.
- The initial full suite had three timeouts. The two affected files passed all seven tests with one worker. The pre-follow-up selection passed 136 tests. Both type checks and boundaries passed. The user approved one initial and three follow-up attempts through OpenRouter, with the original cache behavior.

### Independent verification and evidence controls

- A3 now requires a fresh exact program status per conditional branch. The Node check rejects stale and missing statuses. The scripted Java run proves exit 0, keeps the task open and asks once for the absent exit-2 input after other requirements pass. No synthetic input or independent grading fixture was added to the workspace.
- B1 uses host contracts scoped to the exact requirement, command and status to replace unsupported literals. Retain user and derived assertions. A supplemental observation cannot close a task with no check. Durable observations expire after edits and revision or scope changes. Losing a provider keeps the obligation open on resume.
- B2–B5 are opt-in. The host supplies isolated fixtures, explicit assertions, authorized operations and revision identity. Local tests cover structured values, HTTP, DOM and SQLite. The separate Chrome test uses an intercepted HTTPS route and in-memory SQLite. A 201 with no persisted change fails after reload.
- B6 tests the same failed observation followed by a successful one after an edit through the loop, the IDE runner and the worker engine with scripted model and tools. This exercises local runner integration. Deployed host provisioning and cost per verified cross-domain outcome remain unmeasured. Keep providers disabled by default.

### R4 and A4 follow-up — repetition inside a single reply

- [r22](../../results/ide-matrix/adv-focus-r22/matrix.md), Nemotron run e0392952-7722-428f-921e-95d5ba3f78c4 on 958632e87872478b. T2 correctly named ThreadEstimator.java and offered task_update alone among board actions. T4 closed t1. T8, T9 and T12 offered step tools for ongoing work, but the calls named the closed t1. T10 correctly showed the missing duplicate count. T35 showed the lost r1 behavior. There were 3 repeat turns (67.3k input), no green reruns and 26 successful writes. More editing did not produce a working build. Solar's preflight timed out before any model call.
- T47 seq 737 named the missing fileLineCount declaration, current line 56 and the action needed. The reply repeated “I'll apply this edit now” 1,138 times, spent 32,000 output tokens and made no call. The previous oversized-reply and repeated-reply rules ran only after generation. Writable runs now cancel a repeating visible response, discard its unfinished calls and pause with a durable reason. Provider usage for an interrupted stream may be unavailable.
- Replaying all 96 r21/r22 responses in four-character chunks flags only T47 at 6,776 of 115,291 characters. T46 varied the same intention but eventually made a replace_lines call after 5,050 characters. The early variant of the detector interrupted it, so the reworded-intention check waits for 5,500 characters. Exact cycles have their own shorter threshold. These are replay observations, not a measured billing reduction.
- Independent mode also requires an independent source for behavior. A host may bind a named pre-run test to a requirement and its unchanged source. A test written by the run can prove a request to add tests, but cannot by itself certify the feature. The remaining gap prompts once for an existing fixture or test.

### 2026-12-29 — r20 to r23 audit and offline fixes

- Score history, Nemotron on the advanced task, every run with 36 gates: r36–r42 average 27.9 (7 runs), adv-focus-r1–r10 26.4 (8), r11–r23 with one requirement shown at a time 26.4 (8). The total is flat. Early features rose and late ones fell between r36–r42 and r11–r23: --format=csv 0.71 → 0.12, summary 0.43 → 0.00, sort with top 0.57 → 0.25, new tests 0.29 → 0.12, exit 2 0.71 → 0.25. First writes went from about 240–370 lines to mostly 50–140, and the budget ends before the later tasks come up. No Nemotron run of this task has completed. Open decision: keep one task at a time for closing, but show the whole request from the start.
- The conditional-exit rule (A3) held r3's task open for evidence no project input can give. Measured: r21 T32–T41 226k input tokens, Solar r23 T23–T32 232k, on a program whose own runs showed exit 2. The task is now set aside at once (loop test added); Next no longer asks for an input, and never names a requirement whose text the request does not show.
- Consequence to decide: with A3 a run of this task cannot end as completed, since no project input reaches exit 2.
- Solar r23 T35–T43 (271k): a plan check ran `--sort` with no value and expected a sentence. A check that leaves out a value the request always gives is removed at intake; trajectory replay of that plan confirms it.
- r21 T6–T15 (181k): the shared-method check read "New main()" as a signature. Fixed before this audit.
- r22 and r23: five write_file calls copied the shortened form of older calls (`elided`, no `content`) and got a TypeError. The tool now says what is missing.
- Shared method: none of the eleven recorded Nemotron plans names one. When only that is missing the plan is kept and the one line is asked for, once. Next quotes a signature or nothing, never the plan's prose. A failing check names a new file the program never uses (r20 T5 replay).
- Step tools were offered on 0 of 93 turns in r23, so nothing was added there.
- Checked offline: 301 test files (one timed out under load and passed alone), both type checks, boundaries, lint, both builds. Replay score of r2 and r20–r23: edits 114/114, voice 262/262, checks 48/48, loops 1/2 (r22 seq 268, recorded before these fixes). No paid run.

### 2026-12-29 — both open decisions taken

- The whole request is shown from the start; the board, Next, the requirement list, the plan display and closing stay on one task. The request text no longer changes from task to task.
- A test written in the run counts for a conditional exit code no project input reaches: it must start the program as a process, assert that exact code, be about that requirement and pass on the current code. Checked against the 29 recorded test files that start a process: the five "no rows" tests count, the wrong-extension tests that assert 2 or 1 do not. One Solar file (adv-solar-v10-r1) is not recognized, so it gets no credit.
- When a task is set aside for such a gap, the tasks after it that already pass close in the same turn.

### 2026-12-29 — r24 audit and offline fixes

adv-focus-r24 (nemotron, paused after 20 turns, 24 of 36 gates) never left its first task. Three causes on our side, fixed offline:

- The plan's shared class was staged fourth, and four turns got no instruction to write anything. Its steps now open the first task.
- `rows = readCsv(filePath)` was never used and nothing said so. A returned list that nothing reads is now named as the likely cause.
- The stopped run blamed `System.exit(2)` in `main` over an empty result. It now points at the method the empty value came from.

The eval driver also deletes the Java index each run leaves in the editor profile. Not yet measured in a live run.

### 2026-12-29 — r25 audit and offline fixes

adv-focus-r25 (nemotron, paused at the 1M-token budget after 46 turns, 31 of 36 gates, against 24 for r24) closed its first two tasks. Three stretches used about half the budget:

- T9–T21 (234k input tokens): a method missing in the nested class `RowCollector` got no hint. It now gets its declaration and place.
- T24–T31 (185k): the sizes printed as `0.50 B`, `1.50 KB` and `2048.00 MB`. Each was named, but not that every number was the size in MB. Next now says so.
- T40–T43 (about 115k): `topN` was read from `--top` and never passed on. It is now named as the likely cause, with the unused `setTopN(int)`.

Also fixed: r5's check waited for the request's own sentence and could not pass; a stop took a set-aside task up again beside the active one; Next called a value missing that a printed line held. A scan of 50 earlier workspaces gave 10 findings of the new kind, all of them values that nothing reads. Checked offline only; the effect on a live run is not measured.

### 2026-12-29 — r26 audit and offline fixes

adv-focus-r26 (Nemotron, 35 turns, 1,020k input tokens) scored 32 of 36, against 31 for r25. Every program feature check passed; the four failures come from one test the model wrote. The run did not end by itself: a search pattern froze the editor window, so its log was exported by hand and marked stalled.

- T11–T16 and T22–T27 (about 390k): the count of dropped rows was passed as an `int` and changed inside the method. Next now names this as the likely cause.
- T28–T35 (315k): `testTopN` expects rows sorted by size and passes only `--top=2`. Next now shows that call and the option it leaves out.
- T26: one reply circled through a few sentences for 120,000 characters. Over the recorded replies the new rule stops five, all of them loops, and r26's at about 21,000 characters.
- A note told the model its test header was wrong when a helper wrote the header. Removed.
- The driver now ends a frozen run by itself.

A scan of 51 earlier workspaces found the lost count in four programs, all real. Checked offline only; the effect on a live run is not measured.

## 2026-12-29 — r27 audit and offline fixes

adv-focus-r27: 23/36, paused at the 1M input budget after 45 turns, no task finished. About 527k tokens went on one compile error (T5–T29) and about 396k on one wrong size (T30–T44).

- The compile error (`Comparator.naturalOrder()` on a class with no order) had no hint. It has one now, with a line the harness can apply.
- The wrong size came from `parseFormattedSize("1024")`, which returns 0. The trace stopped at the constructor's parameter. It now reaches the method, and the probe on r27's compiled program returns 0.0.
- The ladder named the print loop although the harness had said the failure was elsewhere. It now shows the traced method.
- The `.xlsx` pattern ending in `$` found only the last row. The compiler check reports that loop.
- `inputsOf` read a run's inputs only for programs in a `com.` package. It now works for any package.
- Two wrong hints (a parameter for `main`, an empty method body) are gone.

Checked offline only; no paid run. A replay cannot show what the model would do with the new hints.

## 2026-12-29 — r28 audit and offline fixes

r28 never compiled: 16/21 gates, 35 turns, 709k input tokens. Turns 7–35 went on one enum constant without a body; Next said "No hint for this error" and "replace only line 305".

Built, tested offline only:

1. From the third try, the whole block, alternating "rewrite it" and "a simpler way".
2. The compiler checker names missing and mistaken methods for any class (`no-impl`, `no-override`). On the 23 recorded cases with these errors it explains 65 of 80; none is reported where javac has no error, and 58 saved workspaces gave no false alarm after one fix (`Comparator.equals`).
3. One hint-pairing rule for the list and the stuck text.
4. The run asks after 6 turns without progress and 8 tries. 6 turns alone, the first idea, would have stopped 44 builds that were mended later.
5. A stuck turn may think, at most twice per error, capped at 6,000 output tokens.

Replay of r18–r28: only r28 reaches the stop, at T13 of 35. It is the only one of the 11 with a stuck stretch that long, so these changes say little about the other runs' scores.

### Are the scores getting worse? All recorded runs, offline

Counting only runs that compiled, 12-25 looks better (30.6 against 27.6 since). That leaves out its two of seven runs that never compiled. With those counted (16 of 36) and at the same budget of about 1M tokens, the means are 26.4 (12-25), 26.4 (12-26), 26.2 (focus r1-8), 27.0 (r9-15) and 25.7 (r16-28): no change, up or down.

What did change:

- r11-r23 mostly hid the later requirements from the model (e137e21). Those 12 runs left 3.3 of 6 features unwritten; the 33 runs that showed the whole request left 0.3. A feature never written failed in 34 of 37 cases. Undone since r24.
- Time with a broken build goes with a low score (correlation -0.56 over 38 runs): under 40% of turns, mean about 28; over 40%, 23.5.
- The three runs with about 1.8-2.2M tokens scored 30, 32 and 34.

Replay of all 300 runs with today's code: edits 2856/2866, notes 11667/11722, checks 1168/1168. It found two faults in the r28 changes, fixed: a stuck error whose fix is an import was told to rewrite an unrelated block, and the two wordings could repeat.

### The five repeated-advice cases, fixed offline

Two of the five were checks no code could pass: remarks in the plan went to the program as arguments (solar adv-focus-r14, r15; also csv-adv-r18), 51 failed results in all. The remark is now taken off when the plan is read. The other three were wording: a later task's requirement named without its failing check (r22), and a missing test asked for in the same words while the edits went to the program (solar v10-plan-r1, twice).

## 2026-12-29 — r29 audit and offline fixes

adv-focus-r29: 30/36, 46 turns, 1.03M input tokens, paused at the budget. The build was broken on 10 turns. Turns 11 to 34 (509k tokens) went on the bad-row message, 36 to 44 (261k) on the CSV format; the tests were written in the last turn and did not compile.

| What we did wrong | Fix |
|---|---|
| Named the summary's print line as the place of a wrong message, three times | The place is the code whose text makes the printed line; none is named when it is not found |
| Said an edit "did not change this result" when the output had changed | Said only of identical output; otherwise what changed is quoted |
| r1 read met while the no-argument check failed from the first green build | The check is tagged for its requirement |
| Gave the failing line back as its own fix (`(long)` on a `Double`) | `longValue()`, `Double.compare`; a line without a certain fix is called the failing one |
| Refused the range it had asked for, because the text came with it | Taken as an ordinary edit |

Found while testing the third fix: with r1 open, Next blamed an unread list for a run that printed nothing. `main` called a method whose body was empty; Next now says so.

Not tested live: the block rewrite for build errors and the early stop did not come up in r29.

## adv-focus-r30 (30 of 36): five fixes and the edit rule, offline (2026-12-29)

About 730k of 1.01M tokens went on two faults in how the program read its options. The cause had been measured (`path = "--sort=size"`) but was shown for one check while Next was about its neighbour; later, `break` ended the option loop at the first file name and three tasks failed for it in turn.

1. A measured cause stays visible for every check it explains.
2. The harness runs the program without the options, then with them in front, and names the loop.
3. One cause is one problem: the run stays on it, and the requirements it fails are named once.
4. The limit on running the program again covers every failing-check message.
5. The model's own run of the same arguments in another order is pointed out.

**Are edit refusals right?** 2,883 recorded Java edits, applied without the guards and read by Java's parser: of the 623 today's tool refused, 397 could not be applied, 206 left more errors, 1 changed nothing, 15 parsed (most wrote lines twice), and 4 would have helped a broken file. The parser now decides instead of a bracket count, and the tool makes the fixes that have one answer. Refusals: 623 to 588, no edit accepted before is refused now, and none leaves more errors than it found.

Offline only. No live run has used this yet.

## adv-focus-r31 (32 of 36): five fixes and prompt caching, offline (2026-12-29)

40 turns, 1.03M input tokens. About 380k went on one fault: `formatSize` divided whole numbers, and Next said the value was already wrong when it reached the parser.

1. Every method the value passes through is run, and the first wrong one is named.
2. Exact fixes for r31's build errors; the whole file is asked for only when the same error stays.
3. Refused edits and unchanged copies of a file leave later requests; one copy of a file is kept.
4. The start of the request is shorter and stays the same; the test file is added at the end when tests come up. The request text stays whole.
5. Three wrong messages: a range our own tool refuses, "add it" for a line that is already there, and rows out of order not mentioned.

**Why so little was cached.** Providers reuse a request only up to the first difference. We changed old placeholders, the Working files block, the facts and the tool list near the front on most turns.

| 26 nemotron runs, replayed | Before | After |
|---|---|---|
| Input tokens | 23.0M | 21.4M |
| Cached (estimate) | 43% | 48% |
| Not cached | 13.2M | 11.1M |
| r31 message tokens | 780k | 628k |

adv-focus-r10 grew 6%: its harness opened every task at once, so the replay shows the test file early. Today one task opens at a time.

Checks: replay score has no new failures (edits 7, advice 55, as before); 290 of 290 corrected lines compile; every harness check passes all 5 correct programs. Offline only. Cached tokens still count in full against the 1M budget.

## History kept by task (decided and built offline, 2026-12-29)

Decision: keep as much as possible; shorten a task's history when it finishes, and move on earlier only when the request is nearly full (70%).

| 17 nemotron runs, replayed | Ten-turn window | By task |
|---|---|---|
| Input tokens | 13.72M | 14.03M |
| Outside the unchanged start | 3.69M | 3.51M |

Old copies of changed files are still removed. Open: whether the 1M limit should count cached tokens in full. No live run yet.

## adv-focus-r32 and its five fixes (built offline, 2026-12-29)

29 of 36 gates, stopped at the 1M budget. About 550k tokens went on two failures whose deciding fact we did not state.

1. The tool list stays the same all run. An identical run of the program on unchanged code is answered with its earlier result.
2. nemotron starts on one known host (CoreWeave, same input price as Fireworks) and moves on if it fails.
3. A line that must not print comes with the rule that says so.
4. A missing last `else` is named with its lines, also when the failure repeats and when the task comes up again. Nothing asks for old code back.
5. stdout and stderr are checked and shown separately.

**Correction.** CoreWeave does not cache more than Fireworks. Over all recorded nemotron runs both reuse about 65%; runs whose host was never known reuse 52%.

Checked by replaying r32 (the missing `else` is now named on the turns that were stuck), and every harness check passes all 5 correct programs. No live run yet. Open: whether the 1M limit should count cached tokens in full.

## adv-focus-r33 and its six fixes (built offline, 2026-12-29)

31 of 36 gates in 40 turns, stopped at the 1M budget; 60% of the input was cached (r32: 24%). The program passed all its checks by T20. About 545k tokens then went on tests whose helper left the program's name out of the `java` command.

1. Next says that the command does not name the program, and gives the line to add.
2. After a red test run the harness runs the program with the tests' own arguments and shows what it prints.
3. That advice also appears while an exit-code rule is still unproven.
4. Failed test runs keep every failing test, in whole lines; when some are cut, Next says so.
5. A text a test looks for that its input cannot give is shown beside what the program prints.
6. The harness keeps the board. The model has no board tools while the plan stands.

Checked on r33's log: from T25 on, Next names the missing line. No live run yet. Open: whether the 1M limit should count cached tokens in full.

## adv-focus-r34 and its five changes (built offline, 2026-12-29)

33 of 36 gates, stopped at the 1M budget. The model kept a total of 2.16 billion in a `long`, which was right, and our build hint told it to cast to `int`, twice.

1. Number types: what receives a value takes the value's type, for every pair of number types. When the code builds and the result is wrong, the data decides.
2. A test helper that never reads the program's output is found per failing test. In r34 an unused second helper hid it.
3. The reader of test commands follows `pb.command().add(…)` and names a helper that starts no `java`.
4. A task that comes back asks for what is still missing, not its first step.
5. **Decided:** a cached token counts as a fifth toward the 1M limit. This closes the question left open since r31.

**Other messages that gave one answer whatever the code said**, now corrected: `= 0` for a variable without a value, "match the call to the parameters", "order two texts" for `||`, a longer error list called a worse edit, "solve it a different way" beside a known cause, a protected file named as the place to add code, and one declaration line per exception where a method needs all of them.

The corpus check used to write a corrected line over the error line instead of where the hint puts it. Checked properly, 45 of 320 corrected lines did not remove their error, all of them exceptions given one at a time. With all of a method's exceptions in one line, all 210 of that kind compile.

No live run yet.

## adv-focus-r35 and its three fixes (built offline, 2026-12-29)

**36 of 36 gates, completed** in 37 turns: the first run of the series to pass them all. 867k input tokens, 353k of them cached (about 585k as the budget counts them). One run does not show that the result holds.

1. **Test arguments.** A helper that filled `pb.command()` under another name was read as passing no arguments, so the harness ran the program without them. They are now read; when they cannot be followed, none are claimed.
2. **Crashes.** The program crashed at line 75 and Next blamed line 193, which prints an unrelated message. The harness now stops the run at the line in the stack trace and names the exception. All 4 recorded crash stops had named the wrong line.
3. **Options that change nothing.** `--format=csv` was read correctly and never used, and Next asked for the reading loop to be corrected (T16 to T25). Next now says whether the program looks for the option, whether its branch is empty, or which variable nothing reads.

Checked on r35's recorded turns: T16 to T22 now name the right place. No live run yet.

## adv-focus-r36 and its five fixes (built offline, 2026-12-29)

**34 of 36 gates, ended as failed** after 59 turns: 1.84M input tokens, 1.10M of them cached (about 965k as the budget counts them). The program was right and the tests were green at the end. The two failed gates are "run completes" and "board is green".

1. **The failure itself.** An edit made the harness reopen a closed task whose dependency was open again. The ledger refused, and that ended the run. The task now stays closed and its check is run again.
2. **Test failures are shown whole.** Next showed the first line of each message, without the output that explained it. It now says which printed line is nearest to the text looked for, or which counted line is no row.
3. **Repeated test failures.** Three failures were listed in the same words from T38 to T55. From the second time, Next takes one test, with its code and the reason.
4. **Plan claims about input files.** The plan said `repos_dupes.csv` alone holds a duplicate. It does not, and the test written from it could not pass. Such claims are now checked and corrected in the step.
5. **Test names.** The last turns went on exact names for tests that were there and green. The words of the name now decide.

Read over all recorded runs, the new messages are true in every case listed. Four forms claimed too much and were cut back: a cut-off message, an empty one, one that shows another stream, and blaming the test while the program is not shown right.

**Seen and left open:** at T58 the model sent back our own placeholder for a shortened call as a `write_file`, which cost one turn.

No live run yet.

### Command output, whole (built offline, 2026-12-29)

The question was why output is filtered at all. The commands we support were cut hardest, and a test run the harness made itself was one line after a turn. In r36 the model had no test output in 6 of its 18 stuck turns.

1. Harness runs are kept like the model's own, until the same check runs again.
2. The small limits are gone. Only a runaway output is cut, in the middle, and it says so.
3. For Maven, Gradle and Java, three kinds of text go: the tool's lines about itself, anything it prints twice, and library frames.
4. Next explains the output and no longer stands in for it.

Checked on 5,240 recorded outputs: 44% shorter, and the same errors and failing tests are found before and after. The size of whole requests hardly changes (-1.9% to +0.3% on 16 runs). No live run yet.

## adv-focus-r37 and its five fixes (built offline, 2026-12-29)

**29 of 36 gates, paused as stuck** after 71 turns: 2.12M input tokens, 1.40M of them cached (about 997k as the budget counts them). r35 had 36 and r36 had 34. About 790k of the counted tokens went on five stuck stretches, and in each the message to the model was wrong or named no place.

1. **Edits refused for the name of the call (T56 to T66).** The model sent `replace_lines` with the old and new text. Seven were refused for missing line numbers, and Next did not mention it. They now run as `edit_file`; all seven apply.
2. **Failures lost behind a single-test run (from T55).** A run of one test replaced the full run, so two of three failures left the request. It now replaces only that test's result.
3. **Paused with work left.** Two tasks set aside once were still open. Set-aside tasks now come back first, each at most twice.
4. **False statements.** "It passed" for a program whose output was wrong, "not compiled or tested yet" after the harness had built, and "helper-only polishing" about an edit that fixed the bug.
5. **Causes.** Next named an unused counter for the bad row and gave no place for the size limit or the double rows. It now names the `return 0L` and the test that misses it, the `Math.round(float)` lines, and the `reader.read()` to delete.

Checked on r37's recorded turns: each message is right about the code as it was at that turn. No live run yet.

**Seen and left open:** a test loop that skipped every row and kept only the summary line got no explanation.

**Replay of all recorded runs:** two new failures. One was a fault in fix 1 (csv-nemotron-r31 seq 141: the file's broken line was put back over the model's correction) and is fixed. The other is r37 seq 773: Next repeats the `Math.round(float)` cause and its line changes on two turns. It is right, and the recorded model never saw it, so it stays listed.

## adv-focus-r38 and its fixes (built offline, 2026-12-30)

**16 of 21 gates, paused as stuck** after 11 turns and 233k input tokens. The one program it wrote never compiled: 8 turns went on line 81, a call that fits no method. Six of its edits failed.

1. **Several type errors came from one declaration**, and Next listed them one by one. It now names the declaration and its correction.
2. **The call that fits no method** got no hint that named the argument. It now does.
3. **"Rewrite the whole block"** was asked for a fix that was not in the block, and hid the other errors. It is now asked only when the fix is inside, and the other errors stay.
4. **A counter changed inside a method** was to be passed in as an `int`, which loses the count. The hint now says to return it or keep it in a field.
5. **The same refused edit three times.** The refusal now names the lines that do not belong, and only the newest copy stays in the request.

With today's code the harness makes the line 25 correction itself and spells out the other two edits. What a model does with that is not known. How the wider gaps were covered is in PLAN-029.
