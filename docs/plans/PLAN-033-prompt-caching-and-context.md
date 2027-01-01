# PLAN-033: prompt caching and context management

Asked on 2027-01-01, as the next step after the r12 runs (react-rating, react-filter, python-sales on nemotron). Source of the external guidance: `large-repo-coding-agent-caching-strategy-v2.md` (uploaded by the user). Its rules are provider-neutral where they matter here; its Anthropic and Gemini code samples do not apply, since nemotron runs through OpenRouter, which caches a prefix automatically and takes no cache markers.

## What the runs showed

Measured on the r12 session logs, no model calls:

| Run | Requests | Share of each request that repeats the start of the previous one | Cached input tokens |
|---|---|---|---|
| react-filter | 48 | 80% | 664k of 1,035k (64%) |
| react-rating | 15 | 58% | 39k of 127k (31%) |

Two changes near the front of the request cause most of the loss:

1. **Changed-file facts sit near the front.** After a write, a core file's copy in the facts is replaced by a pointer ("changed since run start, this copy was removed"). The facts come before the history, so everything after that point is re-read at full price. react-filter request 4: the change at character 2,710 of 19,001.
2. **The history boundary moves mid-run.** The accepted plan call turns into a placeholder ("your plan was accepted…") at request 3 of react-filter, and the placeholder is not constant from the plan turn onward. react-rating request 2 differs at character 4,921 of 7,265.

The tool list is stable (2 distinct lists in 48 requests, the second being the plan turn). Per-request input is 19.6k mean and 33.7k max on react-filter, inside the playbook's compaction range.

## The rules we are checking against

From the playbook, with what each means here:

- **Exact prefix matching.** Every byte before a change is cached; every byte after it is not. Anything that changes near the front costs the whole rest of the request.
- **Layer order, most static first:** system, tools and rules; then the plan and read-only references; then the append-only history; then the current turn. Volatile state goes last.
- **Never change a file that is pinned near the front.** Edited files live in the append-only history.
- **Deterministic serialization.** Sorted tools and keys; no timestamps or counters near the front.
- **Alert below 80% cached on multi-turn loops.** Both r12 runs are below it.

## What to do

In this order. Each step is measured on the recorded logs before any live run.

1. **Measure first.** Add a per-request "reusable prefix" figure to the trace: the length of the unchanged start against the previous request, and the section that changed. Keep it as a measurement, not a gate.
2. **Move changed-file facts to the end.** A changed core file's copy or pointer is projected in the tail, with the working files. The facts keep only what is constant after the run's first build.
3. **Make the plan call constant.** The accepted plan call is one fixed line from the plan turn onward. The board carries the plan's content.
4. **Move the history boundary only at task ends.** Today the short form of old turns is chosen by size. Change it to step at a task's end, so one change near the front happens per task, not per turn.
5. **Check the tool list stays fixed.** Tools offered after the plan turn stay the same; steering goes through Next and call answers, as the cached-start rule already says.
6. **Deterministic serialization.** Sort keys in the wire request and check it is identical for the same input.

## How it is measured

- `npm run context-replay -- <session.jsonl>` on the r12 logs, before and after each step. The score is the cached share of input tokens, estimated from the reusable prefix.
- Acceptance: react-filter and react-rating each reach at least 70% reusable prefix in replay, with no decisive change in the replayed harness decisions (`npm run replay-score -- --only=<runs>`).
- A live run is needed only after the replay passes, and only with approval.

## Not in this plan

- Explicit cache markers and cache TTL choices. They apply to Anthropic and Gemini, not to our OpenRouter route.
- Parallel fan-out workers (playbook type E). Not part of what the harness runs today.
- Compaction by model recap. Already exists; it is reached only when the cheaper steps above do not keep the budget.

## Open

- The playbook suggests reading files in capped line ranges. We put whole files in the facts when they fit. That trades tokens for fewer reads; measure it once the changes above are in.
- Whether the 80% alert holds on react-filter after step 2 is not known until the replay runs.
