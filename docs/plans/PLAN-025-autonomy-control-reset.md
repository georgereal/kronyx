# PLAN-025: Autonomy-controlled harness reset and model testing restart

Reset the harness around one explicit L0–L3 autonomy control plane, make every run reproducible and auditable, then restart sequential IDE-based automated-coding evaluations across frontier, cheap, and open-weight models.

## Summary

The criticism is valid: the harness has outgrown its intended architecture. Behavior is currently distributed across a very large kernel, regex-based model profiles, steering variants, eval-only flags, hardcoded constants, and a small number of user-facing settings. The result is not a controllable system, and the latest runs cannot be treated as clean measurements.

We will use the existing uncommitted `executionMode` work as raw material, but not as the final design. The restart will establish one explicit autonomy ladder, one frozen run-control object, one canonical IDE eval path, and full run provenance before drawing conclusions from live model runs.

## Decisions

- Control shape: named tiers only.
- Direction: higher tier = higher model autonomy / less harness handholding.
- Tiers: `L0 supervised`, `L1 scaffolded`, `L2 guided`, `L3 autonomous`.
- Automatic model-based default: yes, but always with explicit override and logged resolution provenance.
- Existing uncommitted diff: use as raw material.
- Simplification scope: full architecture reset.
- Live IDE jobs: sequential only.
- Matrix coverage: current cheap four + Claude frontier + OpenAI frontier + stronger open weights.
- Safety permissions and resource ceilings remain outside autonomy.

Clarification on scope: durable audit invariants must also remain outside autonomy in practice, because without them neither control nor measurement means anything. Artifact correctness is primarily an eval measurement; the harness must still never lie about completion or permit objectively corrupt artifact shapes such as text-written binary placeholders.

## Current failure evidence

1. `src/harness/core/loop.ts` is ~3,364 lines and mixes phase transitions, recovery, board logic, planning, steering, loop-control application, context triggers, model request handling, finish logic, adaptive special cases, and hardcoded thresholds.
2. Behavioral controls are fragmented across:
   - `src/harness/behaviors/profiles.ts` regex profiles
   - scalar `HarnessBehavior` flags
   - steering variants in `defaults/steering.ts`
   - hardcoded kernel constants in `loop.ts`
   - `kronyx.harness.negativeEvidence`
   - eval-only flags for token ceiling, compaction, wire capture, and the uncommitted `--execution-mode`
3. The current prototype modes (`scaffolded`, `continuous`, `full-continuous`) only partially control planning/steering/board authority. They do not coherently control negative evidence, loop control, working files, tool hiding, circuit breakers, compaction, or observability.
4. Normal users cannot select these modes in the provider/model UI; they are effectively eval-only controls.
5. There are multiple overlapping eval paths: direct engine, IDE-wiring-no-editor, real-editor job, and repro/custom runners. They are useful diagnostics but there is no clearly enforced canonical measurement path.
6. Latest real-editor artifacts do not prove which exact extension build and resolved configuration ran. One failure is consistent with stale or partially rebuilt dev-extension code, so the run cannot distinguish harness bug from measurement artifact.
7. Eval artifacts currently copy provider API keys into `job.json` in plaintext. This is P0 artifact hygiene. Existing artifacts should not be shared; rotate the key if exposure is possible.
8. Eval gates assume one behavioral regime. They are not autonomy-tier-aware, so they can misclassify expected high-autonomy behavior as failure or miss low-autonomy enforcement regressions.

## Target design

### One immutable run-control object

Resolve once at run start, freeze it, and emit it as a durable `harness.control` event:

```ts
type AutonomyTier =
  | "l0-supervised"
  | "l1-scaffolded"
  | "l2-guided"
  | "l3-autonomous";

interface RunControl {
  schemaVersion: 1;
  autonomy: AutonomyTier;
  autonomySource:
    | "run"
    | "job"
    | "model-profile"
    | "measured-profile"
    | "model-class"
    | "global-default";
  planning: { owner: "harness" | "model"; bootstrapBoard: boolean };
  board: { authority: "harness-enforced" | "harness-managed" | "model-owned" };
  steering: Record<string, "off" | "observe" | "advise" | "enforce">;
  loopControl: {
    mode: "off" | "observe" | "advise" | "enforce";
    thresholds: LoopDetectorConfig;
  };
  contextAids: {
    workingFiles: false | WorkingFilesBudget;
    recapMode: "auto" | "manual";
  };
  toolAdaptation: {
    hideRefusedTools: boolean;
    textToolCallRecovery: boolean;
  };
  provenance: {
    extensionVersion?: string;
    buildId?: string;
    bundleHash?: string;
    gitSha?: string;
    gitDirty?: boolean;
    providerId: string;
    modelId: string;
    profile?: string;
    contextWindow?: number;
    contextWindowSource?: string;
  };
}
```

Resolution precedence:

1. explicit per-run or eval-job override
2. explicit provider/model profile setting
3. reviewed measured-profile mapping
4. coarse model-class default
5. global default: `L1 scaffolded` until evidence supports otherwise

### Tier matrix

| capability | L0 supervised | L1 scaffolded | L2 guided | L3 autonomous |
|---|---|---|---|---|
| planning | harness planner | harness planner | model-led bootstrap | model-owned |
| board authority | strict harness enforcement | harness managed | harness managed | model-owned |
| implementation forcing gates | enforce | enforce/advise mix | advise | observe |
| negative evidence | enforce | notes/enforce per matrix | notes | off/observe |
| steering circuit breaker | enforce | advise/enforce | advise | observe |
| loop control | full enforce ladder | enforce ladder | limited intervention | observe only |
| hide refused tools | yes | no | no | no |
| working-files aid | aggressive | selective/off | off | off |
| finish/board invariants | strict | strict | managed | model-owned |
| safety permissions | mandatory | mandatory | mandatory | mandatory |
| audit/event invariants | mandatory | mandatory | mandatory | mandatory |
| resource ceilings | separate control | separate control | separate control | separate control |

The matrix is data, snapshot-tested, and resolved in one place. The kernel must not contain tier names or tier-specific constants.

### Compatibility is not autonomy

These stay separate from the autonomy ladder:

- API shape and provider wire constraints
- output reserve/tokenizer compatibility
- provider reasoning options
- model-specific tool-call syntax recovery
- catalog context-window metadata

These are model/provider compatibility facts, not handholding.

### Architecture reset

Use the durable event schema as the stability boundary and extract the current monolith incrementally rather than attempting a risky big-bang rewrite:

- `RunKernel` — event append/recovery/projection, lifecycle phases, audit invariants only
- `BoardAuthority` — board validation, acceptance orchestration, close/reopen, finish truthfulness
- `InterventionEngine` — steering and loop-control decisions from frozen `RunControl`
- `ContextEngine` — projection, compaction, working files, memory sections
- `ModelGateway` — API-shape adapters and request strategies
- `ToolBroker` — permissions, execution, redaction, result normalization
- `RunObserver` — manifests, traces, wire capture, reports, provenance

Policy modules return normalized decisions; only the kernel emits durable events. `loop.ts` becomes a thin orchestrator.

## Canonical eval path

For the restarted automated-coding-in-IDE measurements, the canonical path is the real-editor `eval:ide-job` path.

- `eval/cli.ts` direct mode and `eval/ide.ts` no-editor mode remain diagnostic comparisons only.
- `eval:repro` remains an interactive reproduction tool, not matrix infrastructure.
- The matrix driver uses only real-editor jobs so results exercise the actual extension, language tools, approval path, and session controller.
- Generated `.mjs` launchers must be reproducible from source and either verified during `npm run check` or moved to clearly gitignored build output. They must not become a second shadow source tree.

## Implementation phases

### Phase 0 — Restore trustworthy measurement

1. Add `docs/plans/PLAN-025-autonomy-control-reset.md` as the execution record.
2. Preserve the current uncommitted diff as prototype material; do not revert it.
3. Fix artifact secret hygiene:
   - never export provider secrets into `eval/results/**/job.json` or reports
   - recursively redact credential-shaped fields in artifacts
   - add a regression scan/test for API-key shapes in eval outputs
   - use environment/secret-reference handoff where reliable; otherwise restrict plaintext handoff to the temporary job workspace and never copy it to results
4. Add provenance:
   - expose esbuild `__BUILD_ID__` in durable run metadata
   - record extension version, bundle hash, git sha, dirty state, provider/model/profile, autonomy tier/source, context window/source
   - write the same metadata into eval artifacts
5. Make the IDE eval driver build or verify the extension before launch so stale `dist/extension.js` cannot silently produce invalid measurements.
6. Run `npm run check` and fix current compile/test breakage before live model conclusions.

### Phase 1 — Control-plane contract

7. Add `src/harness/control/` with tier definitions, feature matrix, resolver, validation, and provenance types.
8. Map prototype modes:
   - `scaffolded` → `l1-scaffolded`
   - `continuous` → `l2-guided`
   - `full-continuous` → `l3-autonomous`
   - strict weak-model enforcement behavior → `l0-supervised`
9. Keep temporary backward-compatible aliases, but always resolve/log canonical tier. Do not retain overlapping public controls long-term.
10. Thread autonomy through:
   - `ProviderSettings`
   - `selectProvider` / provider profiles
   - `assembleHarnessRun`
   - IDE eval jobs
   - cloud worker settings resolution
   - standalone eval diagnostics where applicable
11. Add user controls:
   - provider/model profile autonomy setting (`auto` plus L0–L3)
   - per-run composer override near the existing engine/API-shape selector
   - `--autonomy=<tier>` on eval jobs and matrix runs
12. Emit `harness.control` before planning and surface it in trace/report output.

### Phase 2 — Kernel/policy separation

13. Extract board transition orchestration into `BoardAuthority`, preserving event schemas.
14. Extract loop-control application into `InterventionEngine`; detection can always observe, enforcement depends on tier.
15. Convert steering rules into declarative entries classified as:
   - `safety`
   - `correctness`
   - `scaffolding`
   - `resource`
   - `compatibility`
   - `observability`
16. Move hardcoded intervention thresholds out of `loop.ts` into control/resource configuration.
17. Extract finish/stop logic into an explicit module driven by board authority and tier.
18. Move working-files/context-aid selection into `ContextEngine` and the control matrix.
19. Keep durable-event compatibility where possible; version and test any new event schemas.

### Phase 3 — Deterministic gates before live models

20. Golden control-matrix tests for every tier.
21. Parameterize adversarial scripted-model tests by tier.
22. Parity tests proving extracted modules preserve canonical event sequences.
23. Tier-aware eval gates:
    - L3 is not failed for lacking low-autonomy finish refusals
    - L0/L1 are failed for missing required enforcement
    - audit, honest-output, pairing, and provenance gates apply to all tiers
24. Artifact-hygiene gates fail if secrets appear in exported artifacts.
25. No live model matrix begins until these tests and `npm run check` are green.

### Phase 4 — Sequential IDE matrix

Initial model slate:

- current cheap four:
  - `openai/gpt-5-nano`
  - `upstage/solar-mini-4-5`
  - `google/gemini-3.5-flash-lite`
  - `thinkingmachines/inkling-2-mini`
- Claude frontier:
  - `anthropic/claude-sonnet-5.5` first
  - optional high-cost reference: `anthropic/claude-opus-5.5`
- OpenAI frontier:
  - `openai/gpt-6.2-sol-pro` preferred if confirmed in the active provider catalog; otherwise `openai/gpt-6.2-sol`
- open weights:
  - `qwen/qwen3-coder-next`
  - `nvidia/nemotron-3-super-120b-a12b`
  - optional later references: `z-ai/glm-5.4`, `moonshotai/kimi-k3.1-pro`

Matrix driver requirements:

26. Add a sequential matrix runner that:
   - runs one editor job at a time
   - verifies one build for the whole matrix
   - records model × tier × scenario × build id
   - resumes without repeating completed cells
   - writes a machine-readable and markdown matrix report
   - never writes secrets to artifacts

27. Round 1 — small smoke coding scenario (`code-multiply` or equivalent):
   - frontier: L2, L3
   - cheap/weak: L0, L1, L2
   - open weights: L1, L2
   - goal: verify tier separation and basic automated coding cheaply

28. Round 2 — realistic IDE scenario (`threadestimator-excel-streaming`):
   - run the best smoke tier plus one adjacent boundary tier per model
   - frontier boundary usually L2 vs L3
   - weak-model boundary usually L0 vs L1 or L1 vs L2
   - open-weight boundary usually L1 vs L2

29. Round 3 — confirmation:
   - repeat only borderline/winning cells
   - do not tune from single-run variance

30. Metrics:
   - artifact correctness gates
   - completion honesty/convergence
   - wall time, input/output/cached tokens, cost when available
   - turns/write and tokens/write
   - verification attempts and repeated failure loops
   - intervention count by rule and mode
   - ignored-advice rate
   - re-read/repeated-command rates
   - final user-visible summary quality

31. Decision rule:
   - harness failures invalidate the cell, not the model
   - equal quality prefers higher autonomy
   - lower autonomy wins only with materially better correctness or convergence cost
   - auto mappings change only through reviewed evidence, never silently at runtime

### Phase 5 — Learning profile integration

32. Extend `eval/profiles.sqlite` records with autonomy tier, control hash, build id, and intervention-mode counts.
33. Add model × tier comparison tables; model-only aggregates are insufficient after autonomy exists.
34. Auto resolution reads reviewed mappings from profile/static seed data and always logs the source.
35. Update AGENTS.md after implementation so the documented architecture matches reality.

## First implementation slice

The first slice restores trust before broader refactoring results are interpreted:

1. PLAN-025 document
2. artifact secret redaction + regression test
3. provenance event and eval metadata
4. canonical autonomy types/matrix/resolver
5. `--autonomy` eval-job support with temporary aliases from `executionMode`
6. deterministic control-matrix tests
7. `npm run check` green
8. one real-editor smoke job per tier, inspected for correct resolved control before any model matrix

## Verification

- `npm run check`
- `cd backend && npx tsc --noEmit`
- targeted suites:
  - `test/harness/behavior.test.ts`
  - `test/harness/continuousPlanning.test.ts`
  - `test/harness/steering.test.ts`
  - new autonomy/control/provenance tests
- scripted adversarial tests parameterized by tier
- one real-editor smoke job per tier
- artifact scan for credential leakage
- trace inspection proving `harness.control` matches requested tier and build

## Risks

- A full reset is large; incremental extraction is slower but avoids replacing one untrusted system with another.
- L3 may burn more tokens because loop control is observational; resource ceilings remain separate.
- Existing behaviors may be accidentally load-bearing. Parity tests must come before deletion.
- Initial auto mappings are hypotheses, not facts.
- Historical eval results lack tier/build provenance; they can guide hypotheses but cannot be treated as clean evidence for the restarted matrix.
