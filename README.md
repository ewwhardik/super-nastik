# Super Nastik

**Local-first AI coding agent, desktop workbench, and web chat suite.**

Super Nastik brings a shared local AI engineering and security ecosystem together in one repository:

1. **Terminal Coding Agent (`cli/`)** — `super-nastik`, a zero-runtime-dependency Node.js CLI agent that reads, edits, searches, verifies, and audits local codebases against your own local or hosted models.
2. **Electron Desktop App (`app/`)** — `super-nastik-app`, a native desktop window that imports `cli/src/` directly in Electron's main process with live tool cards, grouped diff approvals, file activity tracking, and a security audit surface.
3. **Nastik Pico Web Interface (`server/` + `public/`)** — a local Express backend and browser UI supporting Ollama and optional NVIDIA NIM models, web search/deep research, artifact editing/preview, specialist skills, and 20 sandboxed server tools.

> **Proprietary Software — All Rights Reserved.**  
> Copyright (c) 2026 Sai Ram Dash. See [LICENSE](./LICENSE) for full terms.

---

## Architecture Overview

```text
super-nastik (workspace root)
├── cli/                        # Standalone terminal coding agent (zero runtime deps)
│   ├── bin/super-nastik.js     # CLI entrypoint (`super-nastik` / `nastik`)
│   ├── src/                    # Core agent loop, tools, parsers, security engines, REPL
│   ├── skills/                 # Autonomous IAM & SOC skill definitions
│   ├── scripts/build-exe.mjs   # Portable bundle & Node SEA executable builder
│   └── test/                   # Unit checks, mock-provider integration tests, PTY tests
├── app/                        # Electron desktop workbench (`super-nastik-app`)
│   ├── src/                    # Main process (`main.js`), core loader (`core.js`), preload
│   ├── ui/                     # Sandboxed renderer UI (strict CSP, zero innerHTML)
│   └── scripts/                # Static wiring/security check (`check.js`) & live mock E2E (`live.js`)
├── server/                     # Express backend (`nastik-ai-server`) for Nastik Pico web UI
│   └── server.js               # Streaming Ollama / NVIDIA proxy, routing, search & tools API
├── public/                     # Nastik Pico static web client (`index.html`, `app.js`, `style.css`)
├── tools/
│   └── check-frontend.mjs      # No-browser sanity & CSS/DOM/motion verification harness
├── agentSKILL.md               # Built-in `nastik-pico-agentic-tooluse` skill prompt
├── financedataanalysisSKILL.md # Built-in `finance-data-analysis-advanced` skill prompt
├── package.json                # Root workspace check & test orchestrator
└── LICENSE                     # Proprietary Software License
```

### How the components fit together

- **`cli/` is the core engine**: Pure ESM on Node.js `>=18.17` with **zero runtime dependencies** (`node:` built-ins only). All state (memory, standing instructions, recall index, checkpoints, learned playbooks) is stored locally in `.super-nastik/`.
- **`app/` shares `cli/src/` directly**: Electron's main process runs Node, so `app/src/core.js` imports `../cli/src` directly without a local socket or HTTP server. Every tool, approval, theme, slash command, and security scanner behaves identically across terminal and desktop.
- **`server/` + `public/` power Nastik Pico**: An Express server (`HOST=127.0.0.1`, `PORT=3000` by default) connecting the browser UI to local Ollama (`http://127.0.0.1:11434`) or optional NVIDIA NIM endpoints, with direct workspace file writes disabled on the web interface by policy.

---

## Prerequisites

- **Node.js `>=18.17`** (Node.js `>=20` required if building single-file executables via `cli/scripts/build-exe.mjs`)
- **A model runtime or API key**:
  - Local: [Ollama](https://ollama.com/), LM Studio, `llama.cpp`, or vLLM
  - Hosted: API key for any supported provider preset (OpenAI, Anthropic, Gemini, NVIDIA, OpenRouter, Groq, DeepSeek, Mistral, Together, xAI, Fireworks, Cerebras, Azure)

---

## Quick Start

### 1. Terminal CLI (`cli/`)

No `npm install` is required — `cli/` uses only the Node.js standard library.

```bash
# Start an interactive session in the current folder
node cli/bin/super-nastik.js

# Or via npm script
npm --prefix cli start

# Attach multiple folders in auto-edit mode
node cli/bin/super-nastik.js ./server ./public --auto-edit

# One-shot non-interactive prompt
node cli/bin/super-nastik.js -p "explain how server/server.js handles /api/chat"

# Security audit mode
node cli/bin/super-nastik.js ./server --hack -p "audit this service and rank findings"

# Check provider connectivity
node cli/bin/super-nastik.js --doctor
```

#### Selected CLI Options

| Flag | Description |
| --- | --- |
| `-m, --model <name>` | Model identifier (e.g., `nastik-pico:base`) |
| `-P, --provider <id>` | Provider preset (`--providers` lists all 18 presets) |
| `--base-url <url>` | Override provider endpoint URL |
| `--api-key <key>` | API key for a hosted provider |
| `--mode <name>` | Permission mode: `ask` \| `auto-edit` \| `yolo` \| `plan` \| `hack` |
| `--auto-edit` / `--yolo` / `--plan` / `--hack` | Shorthand permission mode switches |
| `-p, --print <prompt>` | Execute one prompt, print output, and exit |
| `-C, --add <folder>` | Attach an additional workspace folder |
| `--lean` | Restrict to the 32-tool lean subset for smaller context budgets |
| `--tools-only <list>` | Enable only comma-separated tool groups |
| `--thinking` | Display model reasoning when exposed |
| `--theme <name>` | Theme (`nastik`, `midnight`, `paper`, `ember`, `matrix`, `mono`, or `light`/`dark`/`auto`) |
| `--set key=value` | Override any of the 87 settings (`--settings` lists all) |
| `--no-screen` / `--no-window` / `--window` | Control pinned terminal chrome and window spawning |
| `--demo <iam\|soc>` | Run autonomous Cloud IAM or SOC demonstration harness |
| `--soc [alert-id]` / `--iam [role-name]` | Run autonomous SOC triage or Cloud IAM least-privilege mitigator |
| `--doctor` / `--about` / `--tools` / `--providers` | Diagnostics and built-in reference commands |

#### Packaging the CLI

```bash
# Build portable bundle (with bundled Node binary + launcher) and SEA binary (if postject is installed)
npm --prefix cli run build

# Build portable folder only
npm --prefix cli run build:portable
```

For full CLI command tables, settings, tool descriptions, and architecture notes, see [cli/README.md](cli/README.md), [cli/IDE.md](cli/IDE.md), and [cli/NASTIK.md](cli/NASTIK.md).

---

### 2. Desktop App (`app/`)

```bash
cd app
npm install          # Installs pinned Electron (43.4.1) and electron-builder (26.15.3)
npm start            # Launch Super Nastik desktop window
npm run dev          # Launch with DevTools, menu bar, and terminal output
npm start -- --folder=/path/to/project
```

To package desktop installers (Windows NSIS & portable targets):

```bash
npm --prefix app run dist       # Build NSIS installer & portable binary
npm --prefix app run dist:dir   # Build unpacked app directory
```

Key desktop properties:
- **Zero local server**: `app/src/core.js` loads `../cli/src` directly inside Electron's main process.
- **Sandboxed UI**: `app/ui/` runs with `contextIsolation`, no Node integration, strict Content Security Policy, no `innerHTML`, and a narrow preload bridge (`app/src/preload.cjs`).
- **Security card**: Exposes `/hack` mode, severity floor, live-target host re-entry authorization dialog, Audit trace + structured findings cards, and Range self-verification.

See [app/README.md](app/README.md) for full details.

---

### 3. Nastik Pico Web Interface (`server/` + `public/`)

```bash
cd server
npm install          # Installs express and cors
npm start            # Starts http://127.0.0.1:3000
```

#### Server Configuration (Environment Variables)

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP server port |
| `HOST` | `127.0.0.1` | Bind address |
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Local Ollama endpoint |
| `NASTIK_MODEL` | `nastik-pico:base` | Default model |
| `BODY_LIMIT` | `10mb` | Max JSON request payload |
| `RESEARCH_FETCH_CONCURRENCY` | `4` | Max concurrent deep-research fetches |
| `NVIDIA_API_URL` | `https://integrate.api.nvidia.com/v1/chat/completions` | Optional NVIDIA NIM endpoint |
| `NVIDIA_API_KEY` | `""` | API key enabling `NVIDIA_MODEL` / `google/gemma-4-31b-it` |
| `NVIDIA_MODEL` | `minimaxai/minimax-m3` | Default NVIDIA NIM model |
| `ALLOWED_ORIGIN` | `""` (same-origin only) | Comma-separated CORS allowed origins |

#### Web API Endpoints & Built-in Features

- **API routes**: `/api/models`, `/api/skills/:id`, `/api/search`, `/api/tool`, `/api/route`, `/api/title`, `/api/chat`, `/api/health`.
- **Web capabilities**: Streaming responses, Thinking / Fast answer response modes, Web search & Deep research toggles, Agent mode, Artifact workspace (edit + sandboxed iframe preview), file attachments, and built-in skills (`agent`, `finance`, `coding`, `writing`, `research`, `visualization`).
- **20 sandboxed server tools**: `calculator`, `current_time`, `weather`, `public_api`, `syntax_check`, `code_runner`, `project_check`, `workspace_file` (read-only), `cvss_calculator`, `security_advisor`, `regex_tester`, `jwt_inspector`, `json_format`, `text_stats`, `unit_convert`, `base64`, `hash_text`, `chart_builder`, `table_builder`, `synthetic_data`.

---

## Core Capabilities

- **68 CLI Tools across 13 Groups**: `files`, `code`, `patch`, `verify`, `git`, `worktree`, `web`, `plan`, `agent`, `knowledge`, `audit`, `shell`, `mcp` (`/lean` narrows to 32 tools).
- **Code Intelligence**: Hand-written lexers & symbol indexing across JS/TS, Python, Go, and Rust; outline, symbol lookup, cross-file references, dependency graphs, and change-impact test selection.
- **56 Slash Commands & 87 Settings**: Organized into 10 setting groups (`model`, `machine`, `context`, `learning`, `body`, `limits`, `safety`, `interface`, `tools`, `cost`) with 6 built-in themes.
- **18 Provider Presets**: `ollama`, `lmstudio`, `llamacpp`, `vllm`, `nvidia`, `openai`, `openrouter`, `groq`, `deepseek`, `mistral`, `together`, `xai`, `fireworks`, `cerebras`, `azure`, `gemini`, `gemini-openai`, `anthropic`.
- **Security & Threat Engineering**: Static scanners, conservative taint tracking, STRIDE threat modeling, CVSS v3.1 scoring, OWASP Top 10 / ASVS compliance mapping, CI/CD & dependency checks, fuzzing, PoC reachability, automated remediation, Range self-testing, autonomous SOC triage (`--soc`), and Cloud IAM least-privilege mitigation (`--iam`).
- **Safety & Approval Controls**: Modes (`ask`, `auto-edit`, `yolo`, `plan`, `hack`), workspace boundary containment, destructive-command denylist, `.super-nastik/backups/` checkpoints for `/undo`, and explicit live-target host authorization.

---

## Verification & Checks

From the repository root:

```bash
# Run unit & static checks across all four components
npm run check

# Run full CLI unit + mock-provider integration tests, plus app, web, and server checks
npm test
```

Individual component checks:

| Command | Scope | Notes |
| --- | --- | --- |
| `npm run check:cli` | CLI unit test suite (`cli/test/check.js`) | Requires a capable TTY (`TERM` other than `dumb`) for pinned-screen tests |
| `npm run test:cli` | CLI unit + mock-provider integration suite (`cli/test/run.js`) | Runs real agent loops against a local mock Ollama server |
| `npm --prefix cli run test:pty` | Interactive terminal keystroke tests (`cli/test/pty.js`) | Exercises real TTY input |
| `npm run check:app` | Desktop app static/wiring/security suite (`app/scripts/check.js`) | 71 checks |
| `npm --prefix app run live` | Desktop app live core E2E (`app/scripts/live.js`) | 16 steps against a mock server (no Electron launch required) |
| `npm run check:web` | Web frontend sanity harness (`tools/check-frontend.mjs`) | 52 checks (DOM IDs, CSS tokens, motion, streaming safety) |
| `npm run check:server` | Express server syntax verification (`node --check server/server.js`) | Fast static syntax check |

---

## License

**Proprietary — All Rights Reserved.**  
Copyright (c) 2026 Sai Ram Dash.

Unauthorized access, copying, modification, distribution, sublicensing, or commercial use of any part of this repository without prior express written permission from Sai Ram Dash is strictly prohibited. See [LICENSE](./LICENSE) for the complete license terms.
