# PLAN-032: many classes, Spring, Python data, React

Asked on 2027-01-01: the next areas after the single-program tasks. In this order: a Java feature over many classes, a Spring Boot endpoint, Python data processing, a React feature in TypeScript. Later: a change across frontend and backend.

## Where we stand

- Recorded runs finish more often than they did, and most failures we once put down to the model were the harness's.
- That is not the same as repeatable. Nearly every result is one run on code that changed before the next. So each project of this plan is **run three times on the same code** before we say that it works. Solved means: all three completed and passed every hidden test.
- "Completed" is the run's own word. Only the hidden tests count.

## How each area is built

1. List what goes wrong in this kind of work, from the tools and the language, not from one run.
2. Each entry gets one owner: the harness corrects it, the harness shows it, or the model decides.
3. Build it in the language's module or its rule files. What several languages share goes into `src/languages/engine`.
4. A graded project with hidden tests and a reference.
5. Checks without a model. Then, with approval, the three runs.

## 1. Java over many classes

| What goes wrong | Who | State |
|---|---|---|
| A renamed or removed method is still called elsewhere | harness shows every line | built, for Java, Node and Python |
| New parameters, old calls | harness shows every line | built, for all three |
| An interface changes, its other classes do not | harness shows them | built, for all three (also subclasses) |
| Another return type still compiles where it is put into a text | harness shows the lines, twice at most | built, where the code states its types |
| The tests that use the old form, hidden until the main code builds | harness shows them with the rest | built |
| Advice to bring the old form back although the request asks for the new one | every hint is held against what the request states (`Due`); the half walks check it, 34 of 34 | fixed offline, no live run yet |
| Who uses what the request names, before the first edit | in the project facts | built |
| Shell commands that rename in many files | compiler and tests only | open: what the files were before is not known |
| Same class name in two packages, overloads with the same number of parameters | compiler only | open |

Projects: `java-refactor` (advanced), **`java-billing` (complex, new)**: 14 classes; an interface method and a return type change under all of them.

**First three runs on the same code (2027-01-01, nemotron-3.5-lightning, rounds r9-1 to r9-3): none solved.** One ended as completed with 10 of the 12 project checks failing; two were paused as loops. What kept them back was ours: hints that brought the old form back, requirements closed on old green tests, a right edit that we broke at a `\n`. Built since, tested without a model only:

| What goes wrong | Who |
|---|---|
| The change is not written, and the old tests pass | harness compares the declared types with the request |
| A compile hint that undoes the change | harness gives the line that has to follow |
| Old tests adapted, none added | harness counts tests and assertions |
| Turn after turn of reading | the next request requires the edit |

**Two more single runs, each on newer code: r10 and r11, neither solved.** r11 completed with 7 of 12 project checks (47 turns, 1,026k input tokens). Nine build errors were mended by the harness, none came back and no edit was refused. What is left is in the program, and the harness did not show it:

- the month's total, the statement and the reminder do not go by currency;
- the export prints `Money[cents=5, currency=CHF]`, because a changed return type ends up in a text; the lines were shown twice only;
- a month without invoices ends in an error, from `.get(0)` on a list that can be empty;
- one requirement was closed on the model's word and was wrong.

**Java is parked here (2027-01-01).** These four points are future work, with the three runs that this step needs. The work goes on with Node, React and Python.

## 2. Spring Boot

There: rule files for Spring and its tests, `spring-rooms` (solved), `java-spring` and `spring-shop` (never run by a model).

To list and build: a bean that is missing or there twice; a circular dependency; a test slice without the bean it needs (`@WebMvcTest`, `@MockitoBean`); 400, 404, 405, 415 and 500 in a test, each with the handler it came from; validation without its starter or without `@Valid`; JSON that does not fit its record; a transaction that is called from its own class; `javax` names in a `jakarta` project. The cause in a context failure stands in the last "Caused by", under a hundred lines of trace.

Project to add: one with a database (JPA and H2), since none has one.

## 3. Python data processing

Built, tested without a model only: pytest fixtures and parameters are followed; pandas rules from recorded output; `python-sales` (advanced: two file forms, faulty rows, repeated orders, a table by month) with a `.venv` of its own; common mistakes (`self` left out, a function without its `()`, a file opened for reading); test files beside the code are found.

Open: a merge that multiplies rows and a column that turns to `object` raise no error. They show only as a wrong value, which the followed test shows but does not explain. The same holds for a default list shared between calls. Encodings and very large files have no project.

## 4. React in TypeScript

Built, tested without a model only: rules for React and testing-library; vitest tests are followed through the components; TypeScript's own corrections are compiled before they are offered; `react-rating` (simple), `react-filter` (advanced), `react-cart` (complex).

Open: a stale value in a callback and an effect without its dependency raise no error, and no test of our projects notices them. No rule looks for them in the code.

**Before the first live run of 3 and 4**: the faulty walks (`npm run eval:walk -- --faulty`) have no false message in 54 cases. First scores: 3 of 30, then 17 of 22, then 7 of 7. That shows that the messages are right for these faults. It does not show that a model solves the projects.

## 5. Later: frontend and backend together

Needs two builds and two test commands in one project, which the harness does not know: it takes the first language it finds. The caller search is the first half of it; the second is who uses a URL and a JSON field on the other side.
