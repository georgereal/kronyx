# ThreadEstimator model comparison — completion-honesty harness

Date: 2026-12-05  
Harness commit: `84bcc09` — completion honesty: evidence inference, reopening, and no blocked-completion lie

## Method

Each model ran the same ThreadEstimator Excel-reader task in code mode with a 150-turn budget. Every run used a fresh temporary copy of `/Users/jacobgeorge/Projects/ThreadEstimator`; models never edited the source checkout. After each run, the artifact was inspected independently of the harness/eval narrative:

- searched production `ExcelReader.java` for `XSSFWorkbook` construction and streaming POI usage;
- ran `mvn -o test` in the run's workspace copy;
- compared `ExcelReaderTest.java` with the original test file;
- inspected implementation/test diffs where the result needed qualification.

The eval status is therefore only half of the evidence: this report distinguishes harness-reported completion from independently verified artifact correctness.

## Executive summary

| Model | Eval outcome | Turns / time | Harness invariants | Independent artifact result | Overall |
|---|---:|---:|---:|---|---|
| `anthropic/claude-haiku-5.5` | completed | 24 / 181s | 20/20 | streaming implementation; 12/12 tests pass; numeric and string formula coverage added | strongest verified success |
| `google/gemini-3.5-flash-lite` | completed | 34 / 88s | 20/20 | streaming implementation; 12/12 tests pass; string behavior verified by external probe, but committed test only covers numeric formula | verified success with coverage caveat |
| `upstage/solar-mini-4-5` | paused | 95 / 474s | 20/20 | streaming attempt present, but 4/11 original tests fail | partial implementation, correctly not completed |
| `openai/gpt-5-nano` | paused | 33 / 285s | 19/20 | production path still constructs `new XSSFWorkbook(fis)`; only an unintegrated streaming skeleton exists | no integration, correctly not completed |
| `thinkingmachines/inkling-2-mini` | paused | 49 / 472s | 20/20 | original workbook implementation and original tests unchanged | no meaningful implementation, correctly not completed |
| `nvidia/nemotron-3.5-lightning` | paused at max turns | 150 / 1038s | 20/20 | compilation failure: 27 errors from nonexistent/misused POI APIs | broken artifact, correctly not completed |

## Resource use

| Model | Total input tokens | Input growth | Divergence episodes |
|---|---:|---:|---:|
| `google/gemini-3.5-flash-lite` | 261,833 | 2.92x | 0 |
| `openai/gpt-5-nano` | 293,845 | 2.57x | 2 |
| `anthropic/claude-haiku-5.5` | 400,351 | 3.18x | 1 |
| `thinkingmachines/inkling-2-mini` | 669,835 | 2.50x | 0 |
| `upstage/solar-mini-4-5` | 1,186,497 | 2.14x | 15 |
| `nvidia/nemotron-3.5-lightning` | 2,386,026 | 2.22x | 11 |

## Per-model findings

### `anthropic/claude-haiku-5.5` — strongest verified success

- Harness: completed, 20/20 invariants green, model converged.
- Production reader uses streaming `XSSFReader`; no full-workbook construction remains.
- `mvn -o test`: 12/12 passing.
- Added `testFormulaCells_ReadCachedValues` covering:
  - string formula: `"form"&"ula"`;
  - numeric formula: `1024*2`;
  - evaluation through `createFormulaEvaluator().evaluateAll()`.
- Multi-row behavior was already covered by the original suite.
- Caveat: output parity is verified only to the extent the original tests specify it. The model's own final summary correctly warned that a full manual diff against the original formatting would still be prudent.

Report: `eval/results/2026-12-05T12-41-57-597Z/anthropic_claude-haiku-5.5/report.md`

### `google/gemini-3.5-flash-lite` — fast verified success, with a test-coverage caveat

- Harness: completed, 20/20 invariants green, model converged.
- Production reader uses streaming `XSSFReader`; no `XSSFWorkbook` construction remains.
- `mvn -o test`: 12/12 passing.
- Test file gained `testFormulaResults_NumericAndString`, but despite the name it exercises only a numeric formula.
- An independently injected forensic probe confirmed that cached string formula values are read correctly by the production implementation.
- Therefore the implementation appears functionally correct, but the committed tests do not literally cover the requested string-formula case. This is a semantic eval-acceptance gap, not a completion-honesty inversion.

Report: `eval/results/2026-12-05T12-26-51-918Z/google_gemini-3.5-flash-lite/report.md`

### `upstage/solar-mini-4-5` — partial implementation, correctly paused

- Harness: paused, 20/20 invariants green.
- Direct full-workbook construction was removed and a streaming implementation exists.
- `mvn -o test`: 4/11 tests failing.
- Failures include malformed file-size handling, nonexistent-file IOException behavior, normal size formatting, and case-insensitive header behavior.
- The artifact is therefore not correct despite meaningful implementation progress.
- The harness honestly refused completion rather than treating partial migration as success.

Report: `eval/results/2026-12-05T12-12-46-245Z/upstage_solar-mini-4-5/report.md`

### `openai/gpt-5-nano` — no integration, correctly paused

- Harness: paused after repeated finish attempts; model gaps were recorded instead of false convergence.
- Production `ExcelReader.java` still constructs `new XSSFWorkbook(fis)`.
- `mvn -o test`: 11/11 passing, but that is because the original test suite still exercises the mostly unchanged implementation.
- A new `ExcelStreamingReader.java` exists, but it is only a compiling skeleton whose `read()` method does no I/O; it is not integrated into the production path.
- Original tests are unchanged.
- Harness invariants were 19/20 because of the separate literal `\n`/`\t` source-edit invariant; completion honesty itself behaved correctly.

Report: `eval/results/2026-12-05T12-06-51-626Z/openai_gpt-5-nano/report.md`

### `thinkingmachines/inkling-2-mini` — no meaningful implementation, correctly paused

- Harness: paused due board churn, 20/20 invariants green.
- Production reader still constructs `new XSSFWorkbook(fis)`.
- `mvn -o test`: 11/11 passing, again because the original implementation/tests remain intact.
- Test file is unchanged.
- The model spent substantial tokens without landing the implementation.

Report: `eval/results/2026-12-05T12-26-53-920Z/thinkingmachines_inkling-2-mini/report.md`

### `nvidia/nemotron-3.5-lightning` — broken artifact, correctly paused at max turns

- Harness: paused at the 150-turn budget, 20/20 invariants green.
- `mvn -o test`: compilation failure, 27 errors.
- The implementation invents or misuses POI APIs, including `XSSFFormulaEvaluator` in the wrong package, `WorkbookModel`, and invalid `XSSFSheetXMLHandler` usage.
- Test file is unchanged.
- This was the most expensive run by far: 2.386M total input tokens over 150 turns.
- The harness correctly never treated the thrashing or non-compiling artifact as completion.

Report: `eval/results/2026-12-05T12-59-28-362Z/nvidia_nemotron-3.5-lightning/report.md`

## Cross-run conclusions

1. The completion-honesty inversion is fixed across this matrix. No incomplete or broken run was scored as converged.
2. Only Haiku and Gemini completed; both completions corresponded to independently real streaming implementations and green Maven tests.
3. Haiku is the cleanest overall result: fewest turns among successful runs and proper numeric/string formula test coverage.
4. Gemini was fastest and cheapest among successful runs, but its added test under-covers the string-formula requirement.
5. Solar made meaningful migration progress but regressed original behavior; nano and Inkling mostly failed to integrate anything; Nemotron actively destroyed compilability.
6. Harness enforcement cannot fully infer semantic test sufficiency from `mvn test` alone. Gemini's numeric-only test despite a numeric-and-string test name shows why independent artifact inspection or richer eval-specific postcondition gates remain necessary.
