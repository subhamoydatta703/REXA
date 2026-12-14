# REXA v3 · COSMOS

> **Autonomous Multi-Model Terminal Agent Harness** — engineered to understand software tasks, conduct external web research, safely modify codebases with automated verification, execute commands inside an isolated Docker sandbox, enforce dual-layer safety guardrails with entropy-based secret scanning, and retain explicit user preferences across sessions.

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/subhamoydatta703/REXA" alt="License"></a>
  <a href="https://github.com/subhamoydatta703/REXA/stargazers"><img src="https://img.shields.io/github/stars/subhamoydatta703/REXA?style=social" alt="GitHub Stars"></a>
  <a href="https://github.com/subhamoydatta703/REXA/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/subhamoydatta703/REXA/ci.yml?branch=main&label=CI" alt="CI Status"></a>
  <a href="https://www.npmjs.com/package/rexa-agent"><img src="https://img.shields.io/npm/v/rexa-agent" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/rexa-agent"><img src="https://img.shields.io/npm/dt/rexa-agent" alt="npm downloads"></a>
  <img src="https://img.shields.io/badge/runtime-Bun%20%E2%89%A51.1-f9f1dc" alt="Runtime: Bun">
  <img src="https://img.shields.io/badge/providers-Google%20%7C%20OpenAI%20%7C%20Anthropic-6366f1" alt="Providers: Google, OpenAI, Anthropic">
</p>

<p align="center">
  <img src="./assets/rexa.png" alt="REXA v3 · COSMOS Terminal Interface" width="880">
</p>

> [!WARNING]
> REXA is an autonomous agent harness capable of modifying files and executing commands. Review permission prompts carefully and inspect your permission rules and Docker configuration before running REXA against sensitive environments.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Key Capabilities](#key-capabilities)
- [Multi-Provider Engine & Model Catalog](#multi-provider-engine--model-catalog)
- [Architecture & Execution Pipeline](#architecture--execution-pipeline)
- [Execution Modes & Specialized Agents](#execution-modes--specialized-agents)
- [Interactive Terminal Experience](#interactive-terminal-experience)
- [Editing, Verification & Local Evaluation](#editing-verification--local-evaluation)
- [Available Tools & Permission Policy](#available-tools--permission-policy)
- [Docker Sandbox Environment](#docker-sandbox-environment)
- [Security, Guardrails & Web Retrieval](#security-guardrails--web-retrieval)
- [Configuration & Environment Variables](#configuration--environment-variables)
- [Project Structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Development & Verification](#development--verification)
- [Contributing & License](#contributing--license)

---

## Quick Start

### Prerequisites

| Requirement | Details |
| :--- | :--- |
| **Runtime** | [Bun](https://bun.sh/) `>= 1.1` (CLI uses Bun APIs; Node.js alone is not a replacement runtime) |
| **Code search & snapshots** | [`rg` (ripgrep)](https://github.com/BurntSushi/ripgrep) available on your host `PATH` |
| **Command sandbox** | [Docker Desktop](https://www.docker.com/) running locally for isolated command execution |
| **Model provider key** | At least one API key from **Google Gemini**, **OpenAI**, or **Anthropic** |
| **REXA account** | CLI account token configured via `rexa login` (for normal startup and cloud memory) |
| **Optional integrations** | Tavily API key (web search/extraction fallback), Bright Data token (LinkedIn profiles), Playwright Chromium (`Node.js >= 20`) |

### Install & Launch

```bash
# Install globally
npm install -g rexa-agent

# Authenticate your REXA CLI account
rexa login

# Store an API key for your preferred provider (google/gemini, openai, or anthropic/claude)
rexa config set-provider-key gemini
# or: rexa config set-provider-key openai
# or: rexa config set-provider-key anthropic

# Launch REXA inside any project directory
rexa
```

<details>
<summary><strong>Install from source</strong></summary>

```bash
git clone https://github.com/subhamoydatta703/REXA.git
cd REXA
bun install
bun run typecheck

# Run directly or link globally
bun run rexa
bun link
```

</details>

---

## Key Capabilities

- **Multi-Model Cosmos Engine (`v3.0.1`)**: First-class end-to-end routing across **Google**, **OpenAI** (Responses API), and **Anthropic** (Messages API)—covering planning, coding, research, debugging, supervision, guardrails, and context compaction with zero hidden provider lock-in.
- **Intelligent Multi-Agent Routing**: Dynamically classifies requests into `DIRECT`, `CODE_ONLY`, `RESEARCH_ONLY`, or `RESEARCH_AND_CODE` workflows.
- **Enforced Plan / Act Modes**: Toggle instantly with `Tab`. `PLAN` mode enforces a read-and-web-only tool allowlist at dispatch; `ACT` mode enables full implementation with `ToolDispatcher` validation and permission checks.
- **Controlled Hash-Verified Editing**: Whole-file SHA-256 verification, batch validation, checkpoints, `/diff`, `/undo`, and stale-file conflict recovery prevent blind overwrites.
- **Automated Verification & Bounded Repair**: A dedicated `DebuggingAgent` prepares or reuses behavior-focused tests, executes permission-controlled checks, investigates new failures, and runs up to two bounded repair-and-retest rounds.
- **Docker Sandbox Isolation**: `execute_command` runs inside a capability-dropped, non-root `ubuntu:22.04` container with CPU, memory, PID, and timeout limits managed by a Bun process-group supervisor.
- **Dual Guardrails & Secret Scanning**: Combines Shannon entropy (`> 4.5`) and pattern-based secret scanning with provider-backed input and output safety classification.
- **Live Expandable Activity Stream**: Press `Ctrl+O` while REXA is working to expand or collapse live routing, tool, and step activity; press `Ctrl+C` for immediate task cancellation.
- **Workspace Sessions & Cross-Provider Handoff**: Local workspace-scoped conversations persist provider/model/reasoning metadata and sanitize provider-native state when switching models mid-session.
- **Local Evaluation History & Evidence Export**: Automatically records compact run summaries, compares compatible revisions, and exports chronological redacted JSON/Markdown evidence bundles.

---

## Multi-Provider Engine & Model Catalog

All model-backed subsystems (`Agent`, `ResearchAgent`, `DebuggingAgent`, `Supervisor`, `InputGuardrails`, `OutputGuardrails`, and compaction) route through a single `LLMProvider` abstraction managed by `ProviderManager`. Each task locks an immutable provider/model/reasoning snapshot for deterministic execution.

### Active Model Catalogs

| Provider | Aliases | Default Model | Supported Models |
| :--- | :--- | :--- | :--- |
| **Google** | `gemini`, `google` | `gemini-3.8-flash` | `gemini-3.8-flash`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-3.5-flash-lite` |
| **OpenAI** | `openai` | `gpt-6.2-sol` | `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna` |
| **Anthropic** | `anthropic`, `claude` | `claude-sonnet-5-5` | `claude-sonnet-5-5`, `claude-opus-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`, `claude-sonnet-4-6` |

### Switching Providers, Models & Reasoning

```bash
# Save a validated default selection (prompts only if that provider's key is missing)
rexa config set-provider openai --model gpt-6.2-sol --reasoning high
rexa config set-provider claude --model claude-sonnet-5-5 --reasoning max
rexa config set-provider gemini --model gemini-4-hydrogen --reasoning default

# Inspect saved preferences (never prints credentials)
rexa config show-provider

# Override for a single CLI launch
rexa --provider openai --model gpt-6.2-sol --reasoning high
rexa --provider claude --model claude-opus-5-5
```

Inside an interactive session:
- `/model` (or `/models`) — opens a grouped picker across **Google**, **OpenAI**, and **Anthropic** showing `(configured)` / `(not configured)` status, switches providers automatically, and prompts for supported reasoning effort. Use `/model <model-id>` to switch in one step.
- `/provider` (or `/providers`) — switches providers and restores each provider's last remembered model and reasoning setting.
- `/reasoning` — adjusts reasoning effort for the active model (`/reasoning <level>` or `/reasoning default`).

When switching providers or models mid-session, `SessionRecovery` recovers any interrupted tool turns and strips incompatible provider-native metadata while preserving readable history and complete tool-call/result pairs.

---

## Architecture & Execution Pipeline

```text
User Input
  │
  ▼
[Input Guardrails] ──(blocked)──► Return security rationale
  │ (safe)
  ▼
[Supervisor Routing] (fast classification via active provider)
  ├── DIRECT ────────────► Stream conversational response (no tool overhead)
  ├── CODE_ONLY ─────────► Coding Agent
  ├── RESEARCH_ONLY ─────► Research Agent ──► Validated answer
  └── RESEARCH_AND_CODE ─► Research Agent ──► Bounded brief ──► Coding Agent
                                                                      │
  ┌───────────────────────────────────────────────────────────────────┘
  ▼
[Coding Agent Loop] (up to 60 steps, configurable via --max-steps)
  ├── 1. Generate plan & tool calls via active LLMProvider snapshot
  ├── 2. ToolDispatcher mode & permission validation
  ├── 3. Execute approved tools (Docker sandbox / hash-verified file edits)
  └── 4. Iterate on tool feedback until completion candidate
  │
  ▼
[Feature Verification] (ACT-mode workspace edits & commands)
  ├── DebuggingAgent prepares or reuses behavior-focused tests
  ├── VerificationRunner executes permission-controlled checks
  ├── New failures ──► investigate ──► repair ──► rerun (up to 2 rounds)
  └── Record conclusive results or explicit blocker
  │
  ▼
[Output Guardrails] ──(unsafe/secret)──► Block unsafe candidate
  │ (safe)
  ▼
Final workspace-stability check ──► EvaluationTracker record ──► Terminal output
```

---

## Execution Modes & Specialized Agents

### Execution Modes (`Tab`)

| Mode | Behavior | Allowed Tools | Best Used For |
| :--- | :--- | :--- | :--- |
| **PLAN** | Inspects the repository and public sources, then proposes steps, affected areas, risks, and verification. | Only `read` and `web` tools (`edit`, `command`, `external`, and unclassified tools are blocked at dispatch). | Architecture design, codebase investigation, planning, code review. |
| **ACT** | Investigates, edits, executes commands, and verifies work. | All registered tools subject to permission rules and tool constraints. | Implementation, refactoring, bug fixes, running tests. |

### Specialized Agents

- **Research Agent (`src/agent/ResearchAgent.ts`)**: Strictly read-only and external (`search` and `read_url` only). Cannot inspect local files, write code, or run shell commands. Passes findings to the Coding Agent as bounded untrusted source data (up to 40,000 characters).
- **Coding Agent (`src/agent/Agent.ts`)**: Performs repository discovery (`glob_files`, `search_code`, `read_file`), validated file edits (`code_tool`), and sandboxed command execution (`execute_command`).
- **Debugging Agent (`src/agent/DebuggingAgent.ts`)**: Inspects connected source files and test infrastructure, creates or reuses behavior-focused tests, and investigates recorded failures. It has read/edit tools only—every test command is executed by `VerificationRunner` through normal permission checks.

---

## Interactive Terminal Experience

REXA's terminal UI (`REXA v3 · COSMOS`) runs on a single persistent raw-mode `stdin` dispatcher for responsive input and cancellation:

- **Single active composer**: Border displays live mode, provider, model, and reasoning (`PLAN · Google · gemini-4-hydrogen · default`), collapsing cleanly into `❯ <prompt>` on submit.
- **Keyboard shortcuts**:
  - `Tab` — toggle between **PLAN** and **ACT** modes
  - `Shift+Enter` or `Ctrl+J` — insert a newline in the composer
  - `Ctrl+O` — expand or collapse the live activity log (routing, tool calls, verification steps)
  - `Ctrl+C` — cancel an active run or dismiss an interactive menu cleanly

### Slash Commands

| Command | Description |
| :--- | :--- |
| `/model [id]` | Open the grouped cross-provider model + reasoning picker, or switch directly to `<id>`. |
| `/provider [name]` | Switch between Google (`gemini`), OpenAI (`openai`), and Anthropic (`claude`). |
| `/reasoning [level]` | Set reasoning effort for the active model (`default` or a supported effort level). |
| `/continue` | Resume the latest saved conversation for the current workspace. |
| `/resume [id]` *(or `/resume-chat [id]`)* | Pick a saved conversation for this workspace, or resume `<id>` directly. |
| `/new` | Start a fresh conversation in `ACT` mode while inheriting the active provider selection. |
| `/compact` | Summarize older conversation history while preserving recent turns and original requests. |
| `/diff` | Display the diff for the latest edit checkpoint. |
| `/undo [checkpoint-id]` | Confirm and restore an eligible checkpoint (refuses if conflicting edits exist). |
| `/permissions` | Show default policies, configured workspace rules, and active session grants. |
| `/ps` | List active processes tracked by the Docker sandbox process manager. |
| `/stop [process-id]` | Stop a specific tracked process, or all owned sandbox processes. |
| `/evaluation-task [name\|auto]` | Assign a task name for local evaluation history, or revert to prompt-based grouping. |
| `/evaluations [task-id]` | View recorded task runs, verification summaries, and compatible-run comparisons. |
| `/evaluation-baseline <run-id\|clear>` | Protect a run as the task's comparison baseline, or clear protection. |
| `/evaluation-retention [5-10:MiB]` | Inspect or configure recent run retention and global JSON budget (default `5:20`). |
| `/evaluation-export [target[:json\|md]]` | Export chronological, secret-redacted evidence bundles to `.rexa/exports/`. |
| `/help` | List all local commands. |

---

## Editing, Verification & Local Evaluation

### Controlled Editing & Conflict Recovery

`read_file` returns numbered source lines alongside a whole-file SHA-256 hash (rejecting directories, binary files with NUL bytes, and files over 2 MB). `code_tool` validates every batch before writing and verifies file hashes during writes.

| Conflict Code | Meaning |
| :--- | :--- |
| `STALE_FILE` | File contents changed since the last observed hash. |
| `FRESH_READ_REQUIRED` | Recovery requires a fresh nonempty read before retrying. |
| `STALE_RETRY_LIMIT` | Per-file recovery budget (2 attempts per user task) is exhausted. |
| `RECOVERY_CONFLICT` | Recovery or rollback could not safely complete; further `code_tool` edits are blocked and the checkpoint is retained. |

### Automatic Verification & Repair

In `ACT` mode, coding tasks that modify files or run commands hand off to the three-module verification pipeline (`VerificationWorkflow.ts`, `VerificationRunner.ts`, `VerificationResults.ts`) and `DebuggingAgent.ts`:

- **Zero-config discovery**: Detects `packageManager`/lockfiles and selects finite `typecheck`, `lint`, `test:ci`, and `test:run` scripts (skipping watch/`--fix` scripts).
- **Optional `rexa.verify.json`**: Define up to 10 explicit baseline checks at the project root (up to 5 minutes per check, 10-minute total task verification budget).
- **Bounded repairs**: Up to **2 automatic repair rounds** for newly failing checks (pre-existing baseline failures are tracked separately).
- **Workspace stability snapshots**: Compares non-ignored text files before and after checks (requires host `rg` on `PATH`; 2 MB per file / 32 MB total limit).

<details>
<summary><strong>Example <code>rexa.verify.json</code></strong></summary>

```json
{
  "version": 1,
  "checks": [
    {
      "name": "Type check",
      "command": "bun",
      "args": ["run", "typecheck"],
      "directory": ".",
      "timeoutMs": 60000
    },
    {
      "name": "Unit tests",
      "command": "bun",
      "args": ["test", "tests/unit"],
      "directory": ".",
      "timeoutMs": 60000
    }
  ]
}
```

</details>

### Local Evaluation History & Evidence Export

Every CLI task produces a compact record under `.rexa/past-evaluations/` (protected by a nested `.gitignore`). Compatible runs with matching requirements, starting state, model settings, mode, permissions, and verification plan are automatically compared across REXA revisions.

Use `/evaluation-export` to generate sanitized JSON or Markdown evidence reports under `.rexa/exports/`—provider-native payloads and private reasoning are stripped, and detected secrets are redacted automatically.

---

## Available Tools & Permission Policy

| Category | Tools |
| :--- | :--- |
| **Repository** | `glob_files`, `search_code`, `read_file`, `read_multiple_files` *(plus compatibility aliases `get_project_tree`, `coding_context_tool`)* |
| **Editing** | `code_tool` (create, write, targeted `before`/`after`/`replace`/`delete`, batch operations with hash checks and checkpoints) |
| **Execution** | `execute_command` (Docker), `git_command` (host `/app` or Docker `/workspace`), `poll_process`, `write_process`, `stop_process` |
| **Web Research** | `search` (Tavily or DuckDuckGo), `read_url` (validated HTTP, optional Chromium, Tavily fallback, Bright Data for LinkedIn `/in/` profiles) |
| **Cloud Memory** | `save_memory`, `search_memory` (authenticated, explicit cross-session preferences) |

### Permission Rules

By default, `read` and `web` tools are allowed; `edit`, `command`, and `external` tools prompt for confirmation (**Allow once**, **Allow this exact operation for this session**, or **Deny**). Custom workspace rules live in `~/.rexa/workspaces/<workspace-id>/permissions.json`:

```json
{
  "rules": [
    { "effect": "read", "action": "allow" },
    { "effect": "command", "action": "ask" },
    { "tool": "code_tool", "path": "src/**", "action": "ask" }
  ]
}
```

File tools automatically block symlink escapes and protected paths (`.git`, `node_modules`, `.rexa`, `.aws`, `.ssh`, `.env*` except `.env.example`, `.pem`, `.key`).

---

## Docker Sandbox Environment

`execute_command` runs inside a per-instance Docker Compose container (`rexa_<pid>_<random-id>`):

- **Base image**: `ubuntu:22.04` with `Bun`, `Node.js`, `npm`, `Python 3`, `git`, and `curl`.
- **Isolation**: `cap_drop: [ALL]`, unprivileged `sandbox` user (`UID 1000:1000`), default limits of `1 CPU`, `1GB RAM`, and `128 PIDs`.
- **Process supervisor**: `src/tools/sandbox-supervisor.ts` manages Linux process groups so timeouts (default 60s, max 300s) and cancellations clean up child processes cleanly.
- **Mounts & network**: Host workspace mounts to `/app` (writable); temporary clones stay isolated in `/workspace`. Provider API keys and the Docker socket are never injected into the container. Set `REXA_SANDBOX_NETWORK=none` to disable container networking.

---

## Security, Guardrails & Web Retrieval

- **Dual Guardrails**: `InputGuardrails` screens incoming prompts for prompt injection and jailbreaks; `OutputGuardrails` checks candidate responses before display to prevent internal reasoning or secret leaks. Both route through the active `LLMProvider`.
- **Entropy Secret Scanner (`SecretScanner.ts`)**: Flags known token patterns (JWTs, Stripe keys, AWS keys, password assignments) and alphanumeric tokens (`>= 16` chars) with Shannon entropy `> 4.5`, redacting matches with `[REDACTED]`.
- **SSRF-Safe Web Retrieval**: Rejects private/local/reserved IPv4 & IPv6 addresses, validates DNS results and redirects, blocks HTTPS downgrades, and caps downloads at 2 MB / 30,000 extracted characters.
- **Optional Browser & LinkedIn Extraction**:
  - Install headless Chromium for JS-heavy pages: `bunx playwright install chromium --only-shell` (requires `Node.js >= 20`).
  - Configure a Bright Data account API token (`rexa config set-brightdata-key`) to extract structured personal LinkedIn profiles (`/in/...`).

---

## Configuration & Environment Variables

Credentials are stored in the OS native credential vault (`keytar`: macOS Keychain, Windows Credential Manager, Linux Secret Service) with an AES-256-GCM encrypted file fallback. Non-secret preferences live in `~/.rexa/config.json`.

### CLI Commands & Startup Flags

```bash
rexa login                                            # Authenticate REXA CLI account
rexa logout                                           # Remove REXA authentication token
rexa config set-provider-key <gemini|openai|anthropic> # Store or replace a provider API key
rexa config set-provider <provider> [--model <id>] [--reasoning <level>]
rexa config show-provider                             # View active defaults (no secrets)
rexa config set-key [key]                             # Legacy alias to store Gemini API key
rexa config set-tavily-key [key]                      # Optional Tavily search/extraction key
rexa config set-brightdata-key                        # Optional Bright Data token for LinkedIn
```

Common startup flags for `rexa`:
- `--continue` / `--resume <id>` — resume the latest or a specific saved workspace conversation
- `--provider <provider>` / `--model <id>` / `--reasoning <level>` — override provider settings for a single run
- `-m, --max-steps <number>` — maximum agent steps per task (default: `60`)
- `-n, --name <string>` — override the agent display name (default: `REXA`)

### Environment Variables

Environment variables always take precedence over credentials stored in the local vault (including variables loaded from a project `.env` file):

| Variable | Description |
| :--- | :--- |
| `GEMINI_API_KEY` | Primary Google Gemini API key (`GOOGLE_GEMINI_API_KEY` supported as fallback). |
| `OPENAI_API_KEY` | OpenAI API key for Responses API models. |
| `ANTHROPIC_API_KEY` | Anthropic API key for Claude Messages API models. |
| `TVLY_API_KEY` | Optional Tavily API key (`TAVILY_API_KEY` supported as fallback). |
| `BRIGHTDATA_API_KEY` | Optional Bright Data account API token for LinkedIn `/in/` profile extraction. |
| `REXA_CLI_TOKEN` | Overrides the authenticated REXA CLI cloud token. |
| `REXA_SANDBOX_NETWORK` | Docker sandbox network mode (`bridge` by default; `none` to disable). |
| `REXA_SANDBOX_CPUS` | Docker container CPU limit (default: `1`). |
| `REXA_SANDBOX_MEMORY` | Docker container memory limit (default: `1G`). |
| `REXA_CONFIG_KEY` | Custom 32-byte Base64 key for encrypted file-based config fallback. |
| `LOG_LEVEL` | Set to `debug` for verbose execution logs and stack traces. |

---

## Project Structure

```text
.
├── assets/                          # README and branding assets
├── src/
│   ├── index.ts                     # CLI entrypoint, flags, and subsystem wiring
│   ├── orchestration/               # Orchestrator, Supervisor, routing prompts
│   ├── agent/                       # Agent, ResearchAgent, DebuggingAgent, mode & message contracts
│   ├── providers/
│   │   ├── LLMProvider.ts           # Unified provider interface
│   │   ├── ProviderManager.ts       # Task-scoped immutable provider snapshots
│   │   ├── ProviderFactory.ts       # Provider instantiation and display names
│   │   ├── ProviderRuntime.ts       # Error normalization, secret redaction, bounded retries
│   │   ├── ModelCatalog.ts          # Verified catalogs, validation, discovery cache
│   │   ├── gemini/                  # Google Gemini adapter & model catalog
│   │   ├── openai/                  # OpenAI Responses API adapter, protocol & catalog
│   │   └── claude/                  # Anthropic Messages API adapter, protocol & catalog
│   ├── tools/                       # Repository, editing, checkpoints, Docker, Git, web, memory
│   ├── verification/                # VerificationWorkflow, VerificationRunner, VerificationResults
│   ├── evaluation/                  # EvaluationRecord, EvaluationStore, EvaluationTracker, EvidenceExporter
│   ├── sessions/                    # SessionStore, SessionRecovery (cross-provider handoff), ContextManager
│   ├── guardrails/                  # InputGuardrails, OutputGuardrails, SecretScanner
│   ├── cli/                         # AgentCLI, AgentUI, TerminalState, ProviderCommands, LocalCommands
│   ├── config/                      # ConfigManager (keytar + AES-256-GCM storage)
│   ├── logger/                      # AgentLogger (secret-redacted terminal logger)
│   ├── types/                       # Ambient TypeScript declarations
│   └── utils/                       # ErrorTranslator, cancellation, sanitization, leases
├── tests/                           # Core, web, browser, and Docker test suites
├── docker-compose.yaml              # Sandbox container orchestration
├── sandbox.Dockerfile               # Ubuntu 22.04 sandbox image
└── package.json                     # rexa-agent v3.0.1
```

---

## Troubleshooting

- **Swapped API key still hits old rate limit / quota**: Environment variables and `.env` files in the current directory override keys saved via `rexa config set-provider-key`. Check `$env:GEMINI_API_KEY` / `GEMINI_API_KEY` and any local `.env` file, then restart `rexa`.
- **Verification reports `unavailable`**: Workspace stability snapshots require `rg` (ripgrep) on the host `PATH`—even when commands run inside Docker. Inspect the recorded detail for missing executables, permissions, or Docker availability.
- **Docker sandbox unavailable**: Verify `docker version` and `docker compose version`. On Linux, ensure your user is in the `docker` group.
- **Guardrail blocked input (`Potential secret detected`)**: Never paste API keys or tokens into chat—use `rexa config set-provider-key <provider>` or environment variables.
- **Cloud memory authentication timeout**: Run `rexa login` to refresh your token. Free-tier cloud instances may take up to 60 seconds to wake from idle.

---

## Development & Verification

```bash
bun run typecheck         # Strict TypeScript check
bun run test:core         # Core suite (providers, sessions, editing, verification, evaluation)
bun run test:web          # Web retrieval and mocked LinkedIn extraction tests
bun run test:web:browser  # Playwright Chromium browser tests (requires installed Chromium)
bun run test:docker       # Real Docker container lifecycle tests (requires Docker daemon)
```

For architecture deep-dives, lifecycle rules, and coding conventions, see [DEVELOPMENT.md](./DEVELOPMENT.md).

---

## Contributing & License

Contributions are welcome—please read [CONTRIBUTING.md](./CONTRIBUTING.md) and our [Code of Conduct](./CODE_OF_CONDUCT.md) before opening a pull request.

Licensed under the [MIT License](./LICENSE).
