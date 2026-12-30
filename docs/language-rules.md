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
| `use` | A function of the language's module, by name, for what a sentence cannot work out |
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
| `server` | What tells that a program runs until it is stopped. No check starts it |
| `tool`, `tools` | A build tool or test runner |

A `tool` says how a project that uses it is known (`files`, `runners`), what compiles and tests it (`compile`, `compiles`, `test`, `testOne`), what each goal proves (`commands`), which lines are about itself (`noise`, `frames`), and how its errors and test results are read (`reads`, patterns with named groups). Every field is described in the schema.

## Add a library or a tool

1. Write its JSON file in the language's `rules/` folder. Begin with `"$schema": "../../rules.schema.json"`.
2. Add it to the language's `rules.ts`. A tool also goes into `TOOLS` in the language's `index.ts` and into `src/languages/tools.ts`.
3. Give it real output, not remembered output: `eval/faults/samples/<tool>.json` holds small faulty projects, and `node eval/faults/recordSamples.mjs <tool>` runs them and stores what the tool printed. `PYTEST`, `JS` (a `node_modules/.bin` folder) and `JDK` say where those tools are. A sample whose tool is missing keeps its last output.
4. Run `npx vitest run test/languages`.

The tests fail when a file does not have the form of the schema, when a pattern lacks a group it is read by, when nothing reaches a rule, when an example reaches another rule than its own, and when a recorded output gets no answer. A few outputs are listed there as plain: they say all there is to say.

## Add a language

1. A folder with `rules/`, `rules.ts` and an `index.ts` that fills `Language` (`types.ts`). A part left out means the harness is silent on it.
2. A line in `LANGUAGES` (`index.ts`).
3. Its samples in `test/languages/contract.test.ts`.
4. A project in `eval/projects/`.

## Projects to work on

`eval/projects/<id>/` holds `project.json` (the task), `start/`, `reference/` (a correct solution, laid over start) and `hidden/` (tests the model never sees). Each one is an eval scenario without further code. `npm run eval:projects [-- --only=<id>,<id>]` checks that start fails its hidden tests and that the reference passes all of them. It needs no model.
