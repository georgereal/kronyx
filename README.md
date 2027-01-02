# Kronyx · VS Code coding agent for open-weight models

Kronyx is an open-source AI coding assistant for VS Code. Give it a task and a way to check the result. It can inspect your repository, edit files, run tests and show you the diff alongside the commands it ran.

Use **Qwen3 Coder Next**, **NVIDIA Nemotron** or another tool-calling model through OpenRouter, Vercel AI Gateway or an OpenAI-compatible endpoint. You can also connect to a local model through Ollama. Model availability and tool support depend on your provider.

[Install in VS Code](#local-vs-code-extension) · [See evaluation results](eval/README.md#selected-vs-code-runs) · [Run in the cloud](#cloud-self-hosted)

## Try a task in VS Code

1. Open **Kronyx: Open settings page (custom UI)** from the Command Palette. Add a provider profile, enter its API key and load its model catalog.
2. Open **Kronyx: New task**. Select **Coding** and **Tools** in the model picker. Add **Vision** for screenshots. Coding matches model names, tags and descriptions. The other filters use provider metadata.
3. Compare input and output prices in USD per million tokens. For example, search `tools in<=1 out<5` to find models with input at $1 or less and output below $5. Missing rates appear as unavailable.
4. Choose **Code** and give the agent a concrete check. For a Node.js project, try this prompt.

> Reproduce the failing pagination test with `node --test`. Fix the smallest piece of production code that explains the failure. Keep the existing tests intact, rerun them and show me the diff and test results.

## Why use Kronyx with open-weight models?

A cheaper token can still mean an expensive fix if the agent keeps reading the same files or retrying the same command. Kronyx tracks the work behind a passing check.

- **Keep the relevant evidence in view.** The agent gets current compiler errors and test failures. Older tool output shrinks as the conversation grows.
- **Choose how much guidance to give.** Four autonomy levels range from supervised planning to model-led execution. File and command permissions apply at every level.
- **Check what actually passed.** A successful compile cannot close a step that requires tests. If a later test run fails, Kronyx reopens the affected verification step.

In [selected IDE evaluations](eval/README.md#selected-vs-code-runs), Qwen3 Coder Next passed all 23 checks on a CSV import task and Nemotron passed all 23 on a Node.js pagination task. A harder Excel refactor exposed a missed edge case in two completed runs. Start with a task you can verify in your own project.

## Where does the agent run?

**Local runs** use the agent loop bundled with the extension. Files and commands stay under workspace controls. The configured model endpoint receives prompts and relevant workspace context, which can include code and command output. A hosted model therefore still involves a network request. Local runs work without the Kronyx backend.

**Cloud runs** use a backend worker and an isolated sandbox. The worker shares the same agent core as the extension. Provider catalogs and optional synced rules can change between extension releases.

## Features

### Both modes

- **Tool calling** for file search, edits, terminal commands, planning and context recall.
- **Context engine** — real BPE token counting, multi-tier compaction (tool-result stubbing, reasoning pruning, argument elision, LLM summarization), and embedding-based semantic `recall_context` over the elided transcript. The agent manages its own context window instead of blowing through it.
- **Layered permission rules** — Claude Code-style `allow`/`ask`/`deny` globs (`run_command(npm run test:*)`, `write_file(src/**)`) across global → repo → local layers. Global `deny` is never overridable.
- **Five modes** — `ask` (chat only), `plan` (read-only → saved plan), `code` (writes with approval), `smart`/`agent` (writes auto-approved), `bypass`.
- **Memory** — durable facts via `memory_write`, recalled into later runs (embedding search when configured).
- **Provider profiles** — multiple LLM providers/models with per-mode defaults; keys in OS secure storage, never in settings or the repo.

### VS Code extension

- Run-oriented UI: timeline of task → messages → tool calls (status, duration, tokens), diff review with hunk accept/reject, inline comments.
- Permission cards on gated calls — allow once, for the run, or save a narrow rule.
- Post-run checks (lint/typecheck/test commands you configure), eval harness, usage page.
- Settings page (in-editor or separate window) covering providers, permissions, sandbox and sync.

### Cloud agent

- **Session → sandbox → PR.** Kick a session from the dashboard or the extension; a worker claims it, clones your repo into an isolated sandbox, runs the agent, then commits, pushes and opens/updates a PR on a `kronyx/` branch.
- **Start from anywhere** — default branch, a feature branch, or an open PR (same-repo or fork).
- **Sandbox providers** — E2B (default), Docker, Kubernetes, Vercel Sandbox. `switch_environment` lets the agent swap VM images mid-run when the stack demands it.
- **`browser_use` + screenshots** — a real Chromium (browser-use + Playwright) inside the sandbox for UI work and visual verification.
- **Web dashboard** — session timelines, pending-permission approvals, live context-window meter with pruning history, per-request token/cost charts (input, output, cache read/write, reasoning), GitHub + provider + permission settings.
- **GitHub App integration** — scoped, revocable repo access; no PATs in the codebase.
- **Cross-device settings sync** — provider config, secrets and global permission rules follow your account.

## Architecture

```
┌──────────────────┐        ┌─────────────────────────────┐
│  VS Code ext     │        │  Cloud                      │
│  src/            │        │  web/  (Next.js dashboard)  │
│  run UI, diffs,  │        │   └─ /api/* → backend       │
│  permissions,    │        │  backend/                   │
│  local runs      │        │   ├─ REST API (sessions,    │
│                  │        │   │   runs, usage, github)  │
│  shared core ────┼────────┤   └─ worker: claims jobs,   │
│  src/harness,    │        │      E2B/Docker/k8s sandbox,│
│  src/tools,      │        │      clone → run → commit → │
│  src/sandbox     │        │      push → PR              │
└──────────────────┘        └─────────────────────────────┘
```

The agent core (`src/harness`, `src/agent`, `src/tools`, `src/sandbox/sandboxCore.ts`) is deliberately **vscode-free** — the extension imports it, and the backend worker bundles the same files via esbuild. One implementation of compaction, recall, permissions and the tool surface drives both run modes.

Design docs, ADRs and the plan tracker live in [docs/](docs/README.md); contributor-facing architecture rules in [AGENTS.md](AGENTS.md).

## Quickstart

### Local (VS Code extension)

To build from source, install Node.js 22 or newer and VS Code 1.105 or newer. The build uses the web workspace for the embedded session UI.

```sh
git clone https://github.com/georgereal/kronyx.git
cd kronyx
npm ci
npm ci --prefix web
npm run vsix
version=$(node -p 'require("./package.json").version')
code --install-extension "kronyx-$version.vsix"
```

You can also choose **Extensions → Install from VSIX…** in VS Code. Reload the window after upgrading, then [configure a provider and try a task](#try-a-task-in-vs-code).

### Cloud (self-hosted)

```sh
# backend — copy env vars (see backend/README.md)
cd backend && npm install && npm run build
BACKEND_RUN_WORKER=1 npm start          # API :4000 + embedded worker

# dashboard
cd web && npm install && npm run dev    # UI :3000, proxies /api to :4000
```

Needs MongoDB, a Firebase project (GitHub sign-in), a GitHub App for repo access, and an E2B key (or Docker/k8s/Vercel as the sandbox provider). Details in [backend/README.md](backend/README.md) and [web/README.md](web/README.md).

## Permission rules

Persistent `allow`/`ask`/`deny` rules, layered like Claude Code:

| File | Scope |
| --- | --- |
| `~/.kronyx/permissions.json` | Global — every repo, local and cloud (synced via settings) |
| `<repo>/.kronyx/permissions.json` | Committed — shared with teammates; also applies inside cloud sandboxes |
| `<repo>/.kronyx/permissions.local.json` | Personal — that repo only, gitignored |

```json
{ "permissions": {
    "allow": ["read_file", "run_command(npm run test:*)", "write_file(src/**)"],
    "ask":   ["browser_use"],
    "deny":  ["run_command(rm -rf *)", "run_command(git push *)", "write_file(**/.env*)"]
}}
```

`tool` matches a whole tool; `tool(glob)` matches the target (file path, shell command, URL). Precedence: global `deny` is a hard floor; otherwise the most-local matching rule wins. Unmatched calls fall back to mode defaults. Edit rules in **Settings → Permissions** (extension or dashboard), or via "Always allow this (saved)" on a permission card.

## Configuration

Settings live under `kronyx.*` (VS Code) or the settings page. The ones that matter most:

| Setting | Default |
| --- | --- |
| `provider.id` / `provider.baseUrl` / `provider.modelId` | `openai-compatible` / Vercel AI Gateway / claude-sonnet |
| `agent.defaultMode` | `code` |
| `agent.maxIterations` | `300` |
| `approval.autoApproveWrites` | `false` |
| `sandbox.enabled` / `sandbox.backend` | `false` / `local` |
| `cloud.autoPr` / `cloud.defaultBase` | `true` / `main` |
| `memory.enabled` | `true` |
| `sync.enabled` / `sync.endpoint` | `false` / dashboard URL |

Full list: `package.json` → `contributes.configuration`, or the in-extension settings page.

## Why "Kronyx"?

Named after **Cronus (Κρόνος)**, the Greek Titan associated with time and the cosmic order — a fitting patron for a run-oriented agent that plans, acts, verifies and learns over time. The brand idea is **power, orchestration, autonomy and control**.

## Contributing

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for setup and conventions, [docs/TRACKER.md](docs/TRACKER.md) for open plans and decisions, and [SECURITY.md](SECURITY.md) to report vulnerabilities.

## License

[Apache-2.0](LICENSE). Built on the Apache-2.0 [Cline SDK](https://github.com/cline/cline) — see [NOTICE](NOTICE).
