# PLAN-030: known failures, and who fixes each

Status: built 2026-12-30, offline only. No live run yet.

PLAN-029 measures what the harness says about a failure. This plan lists the failures themselves, from the tools and not from our runs, and gives each one owner. The lists are about Java, JUnit, Mockito, Maven and the shape of a tool call, never about one task.

## Owners

| Owner | When | What happens |
|---|---|---|
| harness | One correction, and it leaves alone what the program does | The harness makes it |
| edit | One correction, and it may change what the program does | The message gives the exact edit; the model takes it or not |
| model | What is right depends on what the program is for | The message says what the tool wants, with the facts |

An entry with no owner, no sample or a wrong correction shows up in its score.

## The lists

| List | Taken from | Command | Result |
|---|---|---|---|
| Compiler messages | javac 25's own message file (511 keys) | `npm run message-score` | 253 samples: 61 harness, 67 edit, 125 model, 0 without an answer, 0 wrong |
| Exceptions, test failures, Maven errors | the JDK's exception classes, JUnit, Mockito and Maven | `npm run failure-score` | 204 samples: 202 explained, 16 with an exact edit, 0 wrong |
| Badly written edit calls | each valid edit, misshapen in one way at a time | `npm run edit-score` | 121 calls: 109 applied, 12 refused with what to send, 0 wrong. Before: 40 applied, 65 refused, 1 unclear, 15 wrong |
| Faults in working programs | written by hand, one change each | `npm run fault-score` | 210 faults. Build errors: 52 of 52 right. Wrong output: 141 of 158 right, 12 wrong, 1 silent, 4 that no check notices |

## Programs the harness had not seen

The score on a program we tuned for says little. New programs were written, and scored once before anything was changed for them.

| Programs | First score, wrong output | First score, build errors |
|---|---|---|
| settings, timetable, depends | 11 of 28 (15 wrong) | 7 of 11 |
| sums (written after the fixes the three led to) | 4 of 16 (11 wrong, 1 no check notices) | 3 of 6 |

- **Expect live runs to land near the first scores**, not near the tuned ones.
- `sums` was fixed for afterwards (about 9 of 16 and 6 of 6 now), so its first score is the honest one. The next measurement needs another new program.

## What the new programs showed

- **A package called `build` was invisible.** Eleven walks through the project left out folders called build, out, target and so on, also inside `src`. `src/tools/buildDirs.ts` has the one rule now.
- **The run trace stopped at lambdas and streams.** It now reads statements inside a lambda, and names the `.filter` that turned a row away, with the values it went by.
- **A whole-number division was blamed on its types.** The message now names the division.
- **A field called `line` matched the word "line" of a missing text**, and a filter was blamed that had nothing to do with it. Only what an object holds is compared now.
- **A check could pass on the wrong output.** An expected line that was only `3` counted as printed when the program printed `line 3` somewhere. It has to be a line of its own now.
- **An error the program throws itself** is named as such, with the line that throws it and how the run got there.
- New causes: rows in the wrong place with their numbers right, and a text read with its blanks.
- New build corrections: an enum value given as text, `sum()` on a stream of objects, dates and amounts with `+` or `<`, and the type a collector makes.

## Added after adv-focus-r39

- Edit calls: quotes left open in `edits` sent as text, a text cut off, a placeholder copied from the history.
- Build errors: a method of a nested or another class (static, on an object, or made static), and an error hidden behind another.
- Wrong output: an option that is read and never reaches the print. The rows are right and written the other way.

## Not covered

- **Faults no check notices** cannot be named: the harness only looks when a check fails.
- **The first three rows show that a message names the right place.** They do not show what a model does with it.
- **Trying small code changes until a check passes** was considered and not built. A change that passes a check is not yet the right change.
