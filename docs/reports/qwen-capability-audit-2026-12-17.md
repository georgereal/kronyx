# Qwen capability audit — 2m-r3 / 2m-r4 / 2m-r5 (2026-12-17)

Scope: the three latest `threadestimator-excel-streaming` runs of `qwen/qwen3-coder-next`
at `l1-scaffolded`, reconstructed turn by turn from `session.jsonl`, including what reached the next
request over the wire (`model.request` messages). No new paid runs.

| run | log | turns | input tok | outcome |
|---|---|---|---|---|
| R3 | `results/ide-matrix/l1-se-qwen-or-2m-r3/…/session.jsonl` | 107 | 2.00M | budget pause; compile green at end, `mvn test` failing (public `read()` signature broken) |
| R4 | `results/ide-matrix/l1-se-qwen-or-2m-r4/…/session.jsonl` | 61 | 1.00M | budget pause; compile green from T25, 7 behavior tests failing for 35 turns |
| R5 | `results/ide-matrix/l1-se-qwen-or-2m-r5/…/session.jsonl` | 113 | 2.02M | budget pause; never reached a passing `mvn test` |

("R5" in the Stage 1 note is 2m-r5. Its counts match: 6 verify-before-reconstruction, 2 verify-starvation,
3 force.edit-only, 21 divergence tasks. The older `l1-se-qwen-or-r5` is a different run.)

## Bottom line

None of the three runs failed for lack of a tool. Each one failed because **knowledge Qwen acquired, or
that the harness owned, did not reach the model in usable form**. In R5 the harness also contradicted
itself at least once in a way that made the code worse. The model's own reasoning failures are real
(R4's tail, checked-exception handling in R3/R5). They are, however, the minority of wasted turns in R3
and R5.

Approximate attribution of turns *after the first implementation write* (judgment calls are noted below):

| class | R3 | R4 | R5 |
|---|---|---|---|
| Tool fidelity (tool returned wrong, misleading or unusable output) | ~10 | 0 | ~12 |
| Research (relevant info found then dropped, or junk injected as authoritative) | ~11 | ~3 | ~4 |
| Context (acquired fact evicted before use) | ~8 | 0 | ~15 |
| Harness interference (a gate refused the reasonable next action, or contradicted itself) | ~4 | ~2 | ~20 |
| Model reasoning (info was present and correct; model didn't use it) | ~45 | ~33 | ~30 |

R4 is the clean model-reasoning case. The API was solved by T25 (Qwen ran `javap` itself), and the last
35 turns flip-flopped `read()` ↔ `processRows(null)`, with both definitions visible in Working files.

## Answers to the four questions

1. **Why isn't Qwen researching effectively?** It searched for the right things. The research backend
   found the right material and then discarded it (E1). Model-facing `web_search` and harness research
   share one Stack Exchange path whose distillation keeps prose first and cuts at 900/1,800 chars. For the
   T8 query, the only answer to pass the relevance gate passed *because of its code*
   (`new XSSFSheetXMLHandler(styles, null, strings, sheetHandler, formatter, false)`), and that code was
   then truncated away. The model saw a paragraph about date formats. The same answer was injected again
   at T109 as "the model's memory of this API is provably wrong — trust these facts over recall".
2. **Why isn't it learning from tool results?** In R5 the results it acted on were wiped. The T32 hover
   (`OPCPackage.getPartsByName(Pattern) : List<PackagePart>`) reached the wire once. On every later turn it
   was a 110-char pointer cut mid-identifier: `…OPCPackage.getPart…`. Qwen searched for that exact method
   at T34 and T35. The OPCPackage member list (naming `getPartsByName`/`getPartsByContentType`/`getPart`) was
   on the wire T50–51 and evicted at T53. T53–T62 are four guessed APIs (`PART_ROOT`, `createPartName`,
   `getPartsByType`, `getPartsByPath`).
3. **Developer-grade intelligence?** Partly. Hover and javap are accurate. The gap is the most basic IDE
   question: *what methods does class X have, with signatures?* No model-callable tool answers it by name.
   `search_symbols` indexes types only, silently ignores `want: ["methods"]`, and tells the model a real
   method "may not exist under that name" (R5 T27/T34/T35/T93, R3 T68). `get_symbol_context` is
   position-based: it can't look up an API before you've written a call to it. `get_signature_help`,
   `get_completions`, `get_call_hierarchy` and `fetch_url` sit behind `use_tool`, which Qwen called
   **zero** times in all three runs. The steering notes keep recommending `get_completions`/`get_signature_help`,
   tools that are not on the offered list.
4. **Are restrictions forcing action before understanding?** Yes, in specific, fixable places. These are
   bugs in the gates, not evidence against gating (E5–E8).

## Episode ledger

Each row: need → tools available → choice → what came back → what reached the next request →
used? → classification.

### R5 (2m-r5)

| # | turns | need | what happened | wire | class |
|---|---|---|---|---|---|
| E1 | T8, T10 | How to read xlsx with the XSSF event API | `web_search` ×2 → same SO answer. Its code shows the exact 6-arg `XSSFSheetXMLHandler` ctor, but the 900-char snippet kept only the prose and the date-output block | prose only | **research**: relevant source found, distillation dropped the payload |
| E2 | T11–T19 | — | First write guesses `SheetHandler`, `getEntryAt`, `getPart()` on `PackageProperties` | — | model (guessing), downstream of E1 |
| E3 | T15, T19 | Fix-the-first-error guidance | `verify-failure-repair` note: "First error: **tool error: exit 1**" (regex `\berror\b` hits the banner line, `defaults/steering.ts:638`) | wrong line | **harness fact bug** |
| E4 | T19 | Real API of the failing classes | `classpath.facts`: correct for `SharedStringsTable.getItemAt(int)`. Members in declaration order, truncated, and led with `PackageProperties` (the wrong owner the bad call resolved to) | present | partly useful |
| E5 | T27, T34, T35 | Does `OPCPackage.getPartsByName` exist? | `search_symbols` → "No symbol matching… it may not exist under that name" (types-only index, `ui/ideTools.ts:201`) | false negative | **tool fidelity** |
| E6 | T32 → T34 | Same | `get_repair_context` hover answered exactly: `getPartsByName(Pattern) : List<PackagePart>` | T33 only; T34+ shows `[tool result compressed: …OPCPackage.getPart…]` (`harnessProjection.ts:644`, 110-char cut) | **context** |
| E7 | T42–T44 | What's wrong at line 82 | `get_repair_context(82, 82)` ×3 → `InputStream` hover; completions render `[object Object]` (`ideTools.ts:728`, `CompletionItemLabel`); no diagnostics in window | useless | model (bad position) + **tool bug** |
| E8 | T44→T45, T61→T62, T88→T89 | — | `force.edit-only` locks to edits. It counts LS calls and reads answered from pinned Working files as "reads" (`loop.ts:1107`), and names the stale sketch step as the open step | — | **interference** |
| E9 | T49–T62 | Which OPCPackage method returns a part by name | `symbol-facts` listed the right member names (no signatures) plus an 80-name `java.util` package dump; `classpath.facts` gave OPCPackage `open/create/flush/close/revert` and cut before `getPart*`. Facts evicted at T53 | member list gone T53+ | **context** + facts relevance |
| E10 | T58 | — | `research.exhausted` pauses with a question reading `"[ERROR] <path><path><path>…<path>:[N,N] cannot find symbol"` | unreadable to user | **harness fact bug** |
| E11 | T63–T76 | Multi-catch of subclass exceptions | Correct javac errors; Qwen tried 6 catch variants | present | **model** |
| E12 | T77–T89 | Is the build green? | T77 `mvn compile \| grep ERROR` matched nothing (build likely green). Tool output: "run the build without grep". T78–T81 `mvn compile` (no grep) **refused ×4** by verify-before-reconstruction, quoting the grep note as "the failure you are repairing". Qwen escaped with 3 edits that put code outside the class (2→5 errors) | — | **interference, caused regression** |
| E13 | T90, T109 | — | Harness research: done-criteria query → empty; "unreported exception" (a language problem, not an API gap) → the date-format answer again, framed as authoritative | junk | **research** |
| E14 | T95, T101 | — | `verify-starvation` refused implementation edits until the *sketch's* acceptance commands (`find … \| grep`, `mvn dependency:tree \| grep poi-`) ran | — | **interference** (root: E16) |
| E15 | T92–T113 | Keep `read()` API, handle checked exceptions | Qwen changed `read()` to throw checked exceptions, broke the spec test, oscillated. Also believed `getItemAt` didn't exist despite T19 facts and a green T97 compile | present | **model** (+ missing caller fact, see F8) |
| E16 | whole run | A board that tracks the work | Planner gave sketch tasks read-only *command* acceptances. `loop.ts:3201` treats any non-`none` acceptance as "predicts work", so the sketch never retired, `plan.owed` never fired, and 21 divergence tasks resulted. Sketch signals point at nonexistent paths (`*XlsxReader*.java`, `src/test/**/*XSSF*Event*.java`), so steps can never close | — | **harness fact bug** |

### R3 (2m-r3)

| # | turns | what happened | class |
|---|---|---|---|
| R3-1 | T3, T7 | `web_search` ×3: date-format answer again; "HSSF vs XSSF vs SXSSF" whose content is an image (text says only "a spreadsheet of each"). Qwen picks `SXSSFWorkbook`, a write-only API, for reading | research + model |
| R3-2 | T14 | Harness research injects POI's component page, cut at the SXSSF paragraph, under **"Use this approach"**. The next paragraph (reads use the XSSF+SAX event API) is past the cap. T15–T25 chase SXSSF reading | **research, harmful** |
| R3-3 | T26–T57 | XSSFReader API discovery: `getSharedStrings` vs `getSharedStringsTable` vs `getStylesData`, ctor shape. `symbol-facts` at T45 named the right members. T41–T44 Qwen asserted both `SharedStringsTable` and `getSharedStringsTable` don't exist | model + tool (names without signatures) |
| R3-4 | T33→T35 | After `force.edit-only`, Qwen called `search_symbols` / `get_symbol_context` to look up the XmlOptions method; refused "never offered" | **interference** (LS tools should be exempt) |
| R3-5 | T68 | `search_symbols("parseFileSize")` → "may not exist" (it was the model's own method) | **tool fidelity** |
| R3-6 | T77, T79 | `mvn compile \| grep -E "error:\|cannot find symbol"` matched nothing while the build **failed**. Tool framed it as "negative result, not an error"; `force.run-acceptance` said the compile "passes"; the harness's own acceptance check said FAILED in the same turn | **harness fact bug**: masked-build classification inconsistent with R5 E12 |
| R3-7 | T58–T92 | Self-inflicted duplicates / static-context errors from multi-edit batches | model |
| R3-8 | T84–T107 | Same checked-exception/public-API break as R5 E15; spec protection refused test edits (correctly) | model (+ F8) |

### R4 (2m-r4)

| # | turns | what happened | class |
|---|---|---|---|
| R4-1 | T1–T21 | 3 `task_replace` in 9 turns, 15 turns before first write (`progress.idle`) | model |
| R4-2 | T22 | Qwen ran `javap` via `run_command` on its own → correct XSSFReader API → green compile at T25. **The only run where API discovery worked, and it used a shell command, not an IDE tool** | positive evidence for F2 |
| R4-3 | T27–T61 | 7 tests fail with `assertTrue(output.contains(…)) ==> expected <true> but was <false>`: no actual output, since the test captures stdout. Qwen never ran the reader to see its output; flip-flopped `processRows(null)` → `read()` → `processRows(null)` while stating in prose that `processRows(null)` prints nothing. Both definitions were in Working files on every turn | **model** (debugging by observation absent) |
| R4-4 | T58 | Harness research on a test-assertion failure: subject `JUnitPlatformProvider`, injected an SO answer about configuring TestNG+JUnit5 surefire, framed as authoritative | **research, wrong rung** |

## Findings → general engineering changes

Ordered by evidence. F1–F7 are deterministic defects; AGENTS.md says to always fix those, and they need
no paid run to validate. Each becomes a scripted adversarial case replaying the episode above.

- **F1 — Masked verification has one meaning everywhere.** A build piped into a filter whose exit says
  nothing about the build (grep no-match) is *unknown*: neither a pass (R3 T79 `force.run-acceptance`) nor
  a failure (R5 E12 verify-before-reconstruction). VBR must allow the unmasked rerun that the tool output
  itself asks for. Cost of the bug: ~13 turns plus a regression in R5.
- **F2 — Research distillation must keep the evidence that earned relevance.** Rank and keep the code
  blocks containing the matched distinctive terms before prose, inside the same cap. Make the
  "provably wrong — trust these facts" framing conditional on the injected text containing the failing
  symbol or class. Don't route language-rule failures (unreported exception, multi-catch) or assertion
  failures to web research at all.
- **F3 — LS answers are facts, not history.** A hover, signature or member list from a language-intel
  tool should go to the Facts block (deduplicated, keyed by symbol), not age through generic compression.
  At minimum, the compressed pointer must not cut inside the signature line (`harnessProjection.ts:644`).
  Facts eviction should prefer keeping entries about symbols still in the current failure.
- **F4 — Classpath/symbol facts ranked by the failing name.** For `getPartsByPath`, lead with the
  nearest members *with signatures* (`getPartsByName(Pattern)`, `getPartsByContentType(String)`,
  `getPart(PackagePartName)`), not declaration order. Drop package dumps triggered by fully qualified
  `java.util`/`java.io`/`org.xml.sax` qualifiers.
- **F5 — Gate accounting.** `force.edit-only` must exempt `LANGUAGE_INTEL_TOOLS` (as AGENTS.md already
  states for the other gates) and reads answered from pinned Working files (they cost nothing and executed
  nothing). It must name the step the failure belongs to, not the first open sketch step.
- **F6 — Sketch retirement and signal validation.** Read-only acceptance commands (find/grep/ls/
  `dependency:tree`) do not "predict work" (`loop.ts:3201`). Planner signal paths that match no file in
  the workspace (non-create steps) should be dropped at intake, not left as unclosable steps.
- **F7 — Small tool/text bugs:** first-error extraction must skip the `tool error: exit N` banner;
  `get_repair_context` must render `CompletionItemLabel` objects; `search_symbols` negatives must say
  "this index covers types only; for a class's methods use …" instead of "may not exist"; failure
  signatures must collapse a path to one `<path>`, and the pause question must quote the real error line.

Capability gaps. These are new surface, so price them on replay before a paid run:

- **F8 — Member lookup by class name.** A model-callable `describe_type`-style tool: class (simple or
  FQN) plus optional name fragment → constructors and methods with signatures and throws clauses,
  backed by the existing `src/harness/tools/classpathFacts.ts` javap reader. R4 shows Qwen will use this
  shape of answer when it gets it (its own `javap` call ended the API phase in one turn). One call would
  have answered R5 E5/E6/E9 (~25 turns) and R3-3 (~30 turns). Offer it directly, not behind `use_tool`,
  and have steering name only tools that are actually offered.
- **F9 — Public-signature fact.** "`read()` originally declared `throws IOException`; the spec test's
  helper catches only that" is a deterministic fact. `implementation.caller-broken` exists for this but
  matches only signature-mismatch errors, not `unreported exception … must be caught` in pre-existing
  callers. Extending that existing rule is cheaper than any new intervention. This affected R3 and R5.

Not recommended (model reasoning; the information was present and correct):

- R4's oscillation, the multi-catch variants, and the SXSSF-for-reading choice. A
  "run it and look at the output" nudge for no-actual-value assertion failures is a plausible candidate,
  but it is an intervention with per-turn cost and only one supporting episode (R4-3). Measure before adding.

## Before the next paid run

1. Fix F1–F7 and add scripted adversarial cases for E3, E6, E8, E12, E16, R3-4, R3-6 (zero API cost).
2. Re-project the three logs with `npm run context-replay` after F3, and confirm the T32 hover and T49
   member list stay on the wire through T62.
3. Offline research replay: rerun the 6 recorded research/search queries through the fixed distiller and
   check the injected text contains the handler constructor or the relevant signatures.
4. Then build F8/F9, and do one paid run against the unchanged task and acceptance. Success means Qwen
   completes independently. Report cost-per-green, not just completion.

## Fixes applied (2026-12-17, uncommitted; validated offline, no paid runs)

| Fix | Change | Offline evidence |
|---|---|---|
| F1 | A grep-hidden build is outcome *unknown*: `verificationOutcomeHidden` / `verificationExitCanBeMasked(cmd, output)` threaded through VBR, failure-repair, error trend, research, step reopening, projection timeline, trace | E12 replay: the T77→T78 unmasked rerun is allowed; test fails with the check removed |
| F2 | `distillAnswer(…, focus)` keeps code containing the query's distinctive terms first under the cap, and drops zero-hit output dumps. Research skips language-rule/assertion failures. "Trust these facts" framing only when the excerpt covers the failing subject | Recorded SO answer 42285272: the 6-arg `XSSFSheetXMLHandler` ctor is now kept at 900 and 1400 chars (it was cut before) |
| F3 | Hover/signature/`get_type_api` answers join the Facts block (`apiLookupFacts.ts`); eviction prefers symbols in the latest failure; pointers never cut mid-identifier; jdt `command:` link targets stripped from hovers | R5 context-replay: the T32 hover declaration is present in 81/114 requests (recorded wire: 1/113); cost +4.4k tokens over the run (+0.3%) |
| F4 | Classpath facts ranked by the failing member names (`rankSignatures`) | `getPartsByPath` → `getPartsByName`/`getPartsByContentType`/`getPart` first |
| F5 | Language-intel calls and pinned-current reads do not count toward the edit-only budget; LS tools stay offered under the lock; the note names the step the failure is about | Loop tests for E8 and R3-4; both fail without the fix |
| F6 | Inspection acceptances (`find … -exec grep`, `mvn dependency:tree \| grep`) don't make a sketch "predict work"; read-shaped signal paths that are globs or name no workspace file become pathless at intake | R5's real sketch retires on the first write with no divergence tasks; the test fails with the old rule |
| F7 | Failure-repair quotes the first real error, not the `tool error: exit 1` banner; the research pause quotes the error; `[object Object]` labels fixed; `search_symbols` empty answer says the index covers types only and points at `get_type_api` | E3/T19 output → `ExcelReader.java:[80,57] cannot find symbol` |
| F8 | New `get_type_api` tool (javap over the resolved classpath, by name, ranked by the guessed member) | Against the real project + POI 5.2.5: `OPCPackage.getPartsByPath`, `SharedStringsTable.getEntryAt`, `XSSFReader.getSharedStrings`, `SheetHandler` all answered with the real neighbours, ~120 ms warm |
| F9 | `implementation.caller-broken` covers `unreported exception … must be caught` in untouched callers and quotes the original throws clause | Unit test on the R3/R5 shape |

Regression suite: `test/harness/qwenAudit.test.ts` (F1–F4, F7–F9), plus loop cases in `forcing.test.ts`
(E8, R3-4, R3-6) and `currentContext.test.ts` (E16). Full suite: 153 files / 1618 tests, tsc, boundaries,
build, panel and wiring smokes green. `npm run context-replay -- <log> --find=a,b` now reports per-needle
survival across turns.

Not yet measured: whether these turn R5 into an independent completion. That needs the one paid run
from step 4 of the validation plan.

## Step replay of all recorded cells (2026-12-17)

`npm run step-replay` (new, `eval/stepReplay.ts`) pushed the recorded model moves of 82 IDE-matrix cells (code-multiply and excel-streaming, all models and tiers) through today's kernel. No paid runs. No cell crashed. Replayed context per request is median 0.62× recorded (range 0.49–0.97). The replay found these harness bugs, each fixed with a regression test that fails without its fix:

| # | Bug | Recorded evidence | Fix |
|---|---|---|---|
| R1 | **Plan-owed completion lie**: a sketch retired on the first write, no implementation plan, then a text-only stop → `completed` while the build was failing | qwen R5 T24–T28 | `finish.plan-owed` stop gate, derived from the log so it survives resume |
| R2 | **Spec protection refused a requested test edit** | code-multiply asks to add a test in `calculator.test.js` | exempt files the request itself names (`requestNamesFile`; negated sentences ignored) |
| R3 | **Crash-resume of an l3 (model-owned) board threw** "step cannot move from pending to done" | every l3 log | `ledger.relaxed` derived from the durable `harness.control` event in `reduce()`, not held in memory only |
| R4 | **A pathless run step could never close**, even after the acceptance command passed | code-multiply plans whose acceptance is `npm test` | a pathless run signal takes the task's acceptance command |
| R5 | **A retroactive "explore" step was unclosable**: reads made before task_replace didn't count, so the model had to re-read or leave the step dead (the old harness closed it on *edits*, which was dishonest the other way) | kimi code-multiply-r3 | read-shaped signals cite any read of the run; writes still need post-plan evidence |

Decisive categories that remain are intended changes made after the recordings:

- the reconnaissance sketch retiring stale on the first write;
- divergence episodes closing stale rather than done;
- listing a directory not closing a "read" step;
- verify-before-reconstruction refusals now allowing language-intelligence and log_slice calls (F1/F5);
- spec protection on excel-streaming, whose task does not name the test file.

The replay cannot answer one question: how qwen responds to `plan.owed` forcing (about 15 writes refused in R5 replay), since the recorded model never saw it. Only a paid run can measure that.

## r2's last mile: one line, and the fact that would have shown it (2026-12-17)

I rebuilt r2's final workspace from the recording with step-replay and ran `mvn test` offline. It reproduces exactly: 11 run, 7 failing, same messages. All 7 come from one line in the SAX `cell()` callback: `CellReference.convertColStringToIndex(cellRef)`. That method takes only the column letters; given "A1" it returns 10, and given "A2" it returns 11. So header columns and data columns never lined up, and every row was skipped. Replacing it with `new CellReference(cellRef).getCol()` makes all 11 pass. qwen wrote the line at ~172k tokens and still had it at ~1.8M.

The model never examined the line. Its two `javap` calls were refused by verify-before-reconstruction, and a signature (`static int (String)`) could not have exposed the misuse anyway. The contract was on disk: POI's doc comment in `poi-5.2.5-sources.jar` says "takes in a column reference portion of a CellRef … 'A' -> 0".

`get_type_api` now reads that jar. It shows the doc and source parameter names (`cell(String cellReference, …)`, `convertColStringToIndex(String ref)`), and the asked-for member's contract survives into Facts. This was verified live against the rebuilt workspace and covered by `test/harness/typeApiDocs.test.ts`.

Limits:
- It helps only if the model looks up the class.
- Sources jars exist only when an IDE or Maven fetched them; nothing downloads them.

## The escalation ladder for "compiles but behaves wrong", and a question rung that reaches the user (2026-12-17)

**Why the question rung never reached anyone.** Across 484 recorded logs it fired once. Four reasons:
- It needed 6 identical failures. Stuck qwen runs verified about 4 times in 900k tokens, and their error text kept changing.
- Its counters were in memory, so every resume reset them.
- When research had no budget left at the trigger count, the question became unreachable.
- When it did fire, the chat showed "Paused (needs input: …). Send a message to continue.", which reads as a limit stop.

**What changed:**
- **Durable episodes.** State is derived from the log on each failure.
- **A cost trigger.** `askAfterTurns`, set per tier in the matrix, sits alongside the failure count.
- **Behaviour rungs.** Library contracts first, then an observe-values method. Web research is still skipped for these failures.
- **The question channel.** The question is emitted as `user.question` and shown in chat as the question itself.

**Step-replay over 82 cells:**
- Contracts fire in 11 cells; r2's note names `convertColStringToIndex` with "column reference portion … 'A' -> 0" at line 245, right next to its `cell(String cellReference, …)` override.
- The observe rung fires in 5 cells.
- The question fires in 9 cells, all stuck qwen runs, roughly halfway through (2m-r3 at T42 of 107, 2m-r5 at T49 of 113), and in no frontier-model run.

**What a replay cannot show:** whether qwen acts on the contracts or the observe method. Only a paid run measures that.
