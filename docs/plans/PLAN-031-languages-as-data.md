# PLAN-031: languages, tools and libraries as data

Asked on 2026-12-30: small fixes first, then other kinds of tasks, then more breadth: Java with Spring Boot and Gradle, then Python, then Node. Each language in a module, and its rules in files that are easy to change.

How to change a rule or add a tool: `docs/language-rules.md`.

## What is there

| Step | What |
|---|---|
| Small fixes | A build fix that worked in the run and is needed again is made at once. Each trace has a summary of what the harness did and what came of it (`src/harness/report/interventions.ts`) |
| Other tasks | `eval/projects`: a bug fix and a refactoring in Java, a Gradle program, a Spring Boot service, a bug fix in Python, a feature in TypeScript. Each has hidden tests, and a reference solution that passes them |
| Java | Gradle beside Maven: facts, run command, classpath, single tests, test results. Rules for Gradle, Spring Boot, JUnit, Mockito |
| Python | unittest and pytest: build check, errors, test results, facts, run command |
| Node | JavaScript and TypeScript, npm, `node --test`, vitest, jest |
| Rules as data | 14 JSON files, one schema, one engine without a language in it |

## What it does not do yet

- **Python and Node have no automatic code fixes.** Their errors are read and explained. Java alone tries corrections by compiling them, follows a value through the running program, and records a failing test.
- **Some Java rules are still code**, where the answer has to be worked out from the source (`compileHints.ts`, `tryFixes.ts`, `whyLine.ts` and others).
- **88 lines in shared files still name a language** (132 before). Expected output is worked out from Java's `printf` only.
- **A command corrected for a missing dependency** is offered in Maven projects only.
- **A server is never started.** Its own tests are the only evidence.
- **Not covered:** React, databases, several services, containers.

## What the offline checks show, and what not

They show that the harness reads what these tools print and that every rule is reached by real output or its own example. They do not show whether a model finishes these projects. That takes live runs.
