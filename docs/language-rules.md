# Languages, tools and libraries

What the harness knows about a language, a build tool or a library is data, in JSON files. Code is only there for what has to be worked out from a project's source.

```
src/languages/
  rules.schema.json      the form of every rule file; editors check against it
  engine/                reads the rule files; knows no language
  java/    index.ts  rules.ts  rules/  java javac junit maven gradle spring mockito
  python/  index.ts  rules.ts  rules/  python pytest
  node/    index.ts  rules.ts  rules/  node npm typescript tests (node --test, vitest, jest)
  other/tools.json       build tools of languages without a module: enough to know a check
```

Shared code (`src/harness`, `src/tools`, `src/context`, `src/agent`) asks `src/languages/index.ts` and names no language. `scripts/check-boundaries.mjs` counts the lines that still do; the count may only go down.

## Change or add a rule

Open the file of the tool, edit, and run `npx vitest run test/languages`. No other file has to change.

```json
{
	"name": "NullPointer",
	"when": "Cannot invoke \"([^\"]+)\" because \"([^\"]+)\" is null",
	"say": "{2|code} is null where {1|code} is called. Find where it gets its value.",
	"example": "Cannot invoke \"String.length()\" because \"name\" is null"
}
```

| Field | Meaning |
| --- | --- |
| `name` | The failure's name without `Exception` or `Error`, or the compiler's code (`TS2322`). Left out: any |
| `when` | A regular expression over the message. `(?m)` in front: `^` and `$` are line ends. Left out: any message |
| `say` | The sentence. Or a list of cases `{ "if": { "1": "pattern" }, "say": "…" }`: the first that fits counts, and with none the next rule is tried. An empty sentence says nothing and stops the search |
| `near` | `{ "of": 1, "words": [...] }`: the word nearest to group 1, at most two letters off, for `{near}` |
| `type` | the number of the group that names a type; the place the project declares it is added (build errors only) |
| `use` | A function of the language's module, by name, for what a sentence cannot work out |
| `beside` | Said in addition to the failure's own explanation: a warning printed beside it (React) |
| `seen` | A pattern the whole output has to match, for a message that means something else in one library (a `KeyError` from pandas) |
| `example` | A text this rule answers. Needed unless a recorded output reaches the rule |

The first rule that fits counts, so the narrow one stands before the wide one.

In a sentence: `{1}` is a group, `{1/2}` the first of the two that is there, `{msg}` the whole message, `{#file}` a word of the project's build tool (`words` in its file, so that one Spring rule says `pom.xml` or `build.gradle`). Filters follow: `{1|code}`, `{1|an}`, `{1|An}`, `{1|trim}`, `{1|lower}`, `{1|title}`, `{1|line}`, `{1|s}`. Java has a few more (`JAVA_FILTERS`).

**What a sentence may say.** What the message means, and a cause only when it is certain. If two things can be wrong, name both. Never offer a change that can alter what the program does as if it were the answer. Never write a rule for one task.

## Parts of a file

| Part | For |
| --- | --- |
| `command` | The whole command failed (program not found, wrong folder). Read first |
| `build` | What a build says about the code or the tests |
| `compile` | A compiler's own messages |
| `compileAndBuild` | Both of these, for a missing library |
| `failure` | Exceptions and failed assertions |
| `frame` | One line of a stack trace: `at` with the groups `path`, `line`, `name` |
| `imports` | The import of a library's method called by its bare name (`names`, `uses`: what the source shows of that library, `import`) |
| `alphabets` | Calls that take the letters or digits of every alphabet. Said only when the request limits them ("only a to z") |
| `server` | What tells that a program runs until it is stopped. No check starts it |
| `tool`, `tools` | A build tool or test runner |

A `tool` says how a project that uses it is known (`files`, `runners`), what compiles and tests it (`compile`, `compiles`, `test`, `testOne`), what each goal proves (`commands`), which lines are about itself (`noise`, `frames`), and how its errors and test results are read (`reads`, patterns with named groups). Every field is described in the schema.

`fetch` says how a tool's failed download and one still under way are recognised, and where its version is written. In `reads.tests`, `place` may be a list of patterns (the first that finds a place counts), and `also` finds the lines below a message that say more than it. `raised` reads the project's line an error came from when that is not the test's own. `grouped` is for a runner that lists several tests above one error.

`changesInPlace` lists the methods that change the value they are called on (`sort`, `push`, `append`). They are named when a test fails only after another one.

What needs code of the language and not a rule: `standsAt` (where a process that hangs stands), `tests.follow` (a failing test followed through the project's code: every call with its arguments and lines; the shared code decides what is shown), `tests.written` (the source line of a compiled test) and `tests.watch` (a test file that writes down what its variables get from calls, for running the tests on the code before and after a change: a few lines in `<language>/watch.ts`, the rest is `engine/watch.ts`). A language that leaves them out loses only that help.

## Look something up after a failure

`looks` is a list of questions the harness answers by itself after a failed command:

```json
{
	"when": "Port (?<port>\\d{2,5}) was already in use",
	"run": ["lsof", "-nP", "-iTCP:{port}", "-sTCP:LISTEN"],
	"keep": "^(?!COMMAND)",
	"say": "What listens on port {port}:",
	"example": "Port 8080 was already in use."
}
```

- `when` is looked for in the failed output. Its named groups go into `run` and `say`. Filters: `{group|slashes}`, `{file|base}`, `{file|code}`.
- `run` is the command, word by word. No shell reads it. The program and every argument have to be in `ALLOWED` in `src/languages/engine/looks.ts`, which holds only what reads. A value that is not a plain name or path is never used.
- `keep` picks the lines that matter. When none fits, nothing is shown. `max` limits them (10).
- `use` stands in the place of `run` where the answer is read from files. `pythonNames` and `nodeNames` say what a module holds. `pythonHome` and `nodeHome` say where a name belongs that the file uses and does not have: a method of the same class, another file of the project, a built-in module, an installed package the project uses.

## Show a library feature that is new to the project

`Language.guide` returns what a text needs of an installed library that no source uses yet. The language reads declarations
into `GuideType`s (`src/languages/engine/guide.ts`); how the parts connect, the example and the wording are shared. Read
files, never load them. `Language.libraries` returns a text that changes when the project's libraries do.

## Add a library the project does not have

`Language.packages` (`src/languages/engine/packages.ts`) answers four things about a library by its name: whether the project
declares it, whether it is part of the language, what its registry says (`lookup`, through a `get` that is passed in, so tests
use recorded answers), and how this project adds one (`add`, one instruction that follows the lock file or build file it has).
It installs nothing.

## Read test results from the runner's own report

By default the harness reads failing tests from what the runner prints. It can instead ask the runner for its report and read that: `testResults: "reports"`. This is an option (`text` is the default) so that both ways can be compared.

- Setting: `kronyx.harness.testResults`.
- Evals: `--test-results=text|reports` for `eval:ide-job`, the matrix, `eval:walk` and `lib-faults`; `eval:tiers` also takes `both`, which runs each project once each way.

`reads.tests.report` in a rule file says how a runner is asked:

| Field | Meaning |
|---|---|
| `form` | How the report is written: `junit` (XML), `jest` (JSON), `events` (the lines of `node/reporter.ts`) |
| `env` | Variables that ask for it; what they hold already is kept |
| `args` | Arguments that ask for it, for a runner that has no variable |
| `unless`, `reads` | Not asked for when the command or one of these files matches: the project has reports of its own |
| `ask` | A command that says what this version can do, `{answer}`; an empty answer means no report |

- The report goes to a temporary folder outside the project and is deleted once it is read. The command's output and exit code stay as they are.
- A report that is missing, unfinished or in an unknown form is not used: the printed text is read, as with `text`.
- Asked today: `node --test`, pytest, vitest, jest. Maven and Gradle always write report files, and those are read either way. `unittest` has no report. Commands that run in a cloud sandbox or a container are read as text.

## Add a library or a tool

1. Write its JSON file in the language's `rules/` folder. Begin with `"$schema": "../../rules.schema.json"`.
2. Add it to the language's `rules.ts`. A tool also goes into `TOOLS` in the language's `index.ts` and into `src/languages/tools.ts`.
3. Give it real output, not remembered output: `eval/faults/samples/<tool>.json` holds small faulty projects, and `node eval/faults/recordSamples.mjs <tool>` runs them and stores what the tool printed. `PYTEST`, `JS` (a `node_modules/.bin` folder) and `JDK` say where those tools are. A sample whose tool is missing keeps its last output. `react` needs `JS`, and `pandas` needs `PANDAS`, a Python that has it.
4. Run `npx vitest run test/languages`.
5. Run `npm run mistake-score` (see below).

## Try common mistakes

`npm run mistake-score [-- --only=java|node|python|<file>] [--list]` takes correct sources, makes one common mistake in each place it can (a class name or an import dropped), runs the real compiler or program, and asks what the harness would say. `fixed` means the harness mends it itself, `named` means the message gives the full name to use, `wrong` means it sends the model somewhere else. Wrong is worse than silent. Do not tune a rule to these sources: add new ones to `eval/faults/mistakes/` and report their first score.

The tests fail when a file does not have the form of the schema, when a pattern lacks a group it is read by, when nothing reaches a rule, when an example reaches another rule than its own, and when a recorded output gets no answer. A few outputs are listed there as plain: they say all there is to say.

## Add a language

1. A folder with `rules/`, `rules.ts` and an `index.ts` that fills `Language` (`types.ts`). A part left out means the harness is silent on it.
2. A line in `LANGUAGES` (`index.ts`).
3. Its samples in `test/languages/contract.test.ts`.
4. A project in `eval/projects/`.

## Projects to work on

`eval/projects/<id>/` holds `project.json` (the task), `start/`, `reference/` (a correct solution, laid over start) and `hidden/` (tests the model never sees). Each one is an eval scenario without further code. `npm run eval:projects [-- --only=<id>,<id>]` checks that start fails its hidden tests and that the reference passes all of them. It needs no model.

A project with a `requirements.txt` gets a `.venv` that is a link to the Python folder in `KRONYX_EVAL_PYTHON`. That Python has to have the packages: nothing is installed.

### Tiers

Each project names its stack (maven, gradle, spring, python, node) and its tier in `project.json`. `eval/projects/tiers.json` says what a tier means and what a run in it may use. Every stack has a project in every tier; a test holds that.

| Tier | What it asks |
| --- | --- |
| simple | One file to change, one or two points |
| advanced | Three to six points over two to five files, each on its own |
| complex | Five to seven points that affect each other, over most of the project |

A model is measured before its first run: `npm run eval:stress -- --model=<id> --save` (live, at most 30 short replies) finds how many files it writes in one reply, which its runs then ask for, and how many separate requests in one message it acts on (saved, not used yet). Every try is kept under `results/stress/<model>/<time>/`. `npm run eval:stress -- --check` tries the stress projects (`eval/stress/<language>` and `eval/stress/<language>-tasks`) with their own solutions, without a model. `--reply-files=N` sets the number for one run.

`npm run eval:tiers` shows what a model has solved and what comes next, and runs nothing. With `--run` it runs what comes next (live, costs tokens). A stack goes on to its next tier when its tier is solved: every run completed and every check of the project passes. After a change to the harness begin a new round (`--round=r2`).

### The walk

Three more walks look at work that is not right yet:

- `npm run eval:walk -- --unfinished`: a correct solution with one requirement left out (`eval/walk-unfinished.json`). It must not end as met, `Next` has to show the requirement and what is missing, and the user has to be told.
- `npm run eval:walk -- --half [--order=first,last]`: the correct solution written one file at a time. No message may ask for the old form back, offer to undo a finished file, or call the change stuck.
- `npm run eval:walk -- --faulty [--set=first|second|third] [--kind=<text>]`: a correct solution with one known fault (`eval/walk-faulty.json`). Until the fault is mended no message may be false, blame another line or a right test, or end the run. `shown` means that the faulty line is in `Next`, `silent` that it is not, `unseen` that no test of the project notices the fault (then the case is of no use). Read the messages with `--list` as well: the check finds only the kinds of false statement it knows. New faults go into a new set, and its first score is the one that counts.

`npm run eval:walk` sends the correct solution of each project through the harness, with a scripted model and real builds. No model is called. Its styles:

| Style | What the scripted model does |
|---|---|
| `loose`, `careful` | A plan with few details, or with every detail |
| `guess` | Its plan expects a wrong output |
| `beside` | Answers a question and runs the tests in the same reply |
| `shared` | Names a method nobody calls and a test nobody writes, cuts the test output with `head`, and looks around instead of editing |
| `late` | Says it is done before it has written the tests |
| `random:<seed>` | One of the styles above, with stray moves taken from recorded runs: odd commands, malformed edits, empty replies, summaries of another task |

`--seeds=1,2,3` sets the random walks, `--jobs=4` how many run at once, `--out=<folder>` keeps their logs. The recorded moves are in `eval/walk-moves.json`; `python3 eval/harvestMoves.py` collects them again from the logs in `results`.
 When a run does not complete, or right code is called wrong, the harness is at fault. Without options it walks the cases of `eval/walk-cases.json`: one for each fault it has found, with the reason. That is the check before a live run. A new fault gets a case only when no case there shows it. `--only` and `--plan` look at one project or style; `--all` walks everything and is for a change that reaches every run. `--list` prints every `Next:` line, which shows an instruction that misleads even when the run completes.

A hidden test may only ask for what the task says. When a run fails one, read the task again before the model is blamed.
