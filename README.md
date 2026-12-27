# Anther-IDE (Aether IDE v2.0)

Self-hosted **24×7 Antigravity-style Agentic Web IDE** powered by Node.js, native `node:sqlite`, and Python Lab — accessible from any browser with detached background tasks, a universal multi-provider AI bridge, a 2-AI Auto-Pilot Supervisor (`/setup`), persistent cross-model memory, lazy-loaded `SKILL.md` skills, and SQLite response/token caching.

## Key Features
- **24×7 Detached Agent Loop:** Tasks execute on the server independently of your browser tab. Refresh (`F5`), close the browser, or disconnect and automatically reattach via SSE.
- **Universal Model Bridge (`src/services/aiProviders.js`):** Works across **OpenAI-compatible**, **OpenRouter**, **Anthropic Claude**, **Google Gemini**, **Ollama**, and custom proxies with:
  - Malformed tool JSON detection & self-repair
  - Automatic HTTP `400` downgrade (strips unsupported `tools`, `reasoning_effort`, `thinkingConfig`, `temperature`, falling back to XML `<tool_call>` when needed)
  - Consecutive `tool_result` merging for Anthropic/Gemini
  - Ollama multi-step `tool_calls` history serialization
  - Empty-output nudge for thinking-only turns
  - Parallel read-only tool batching (`Promise.all`)
  - Visual image `read_file` support when Image/Vision toggle is ON
- **Two-AI Auto-Pilot Supervisor (`/setup`):** Connects a second AI API to read the Worker AI's output + recent tool actions + workspace files, answer questions, prevent premature `DONE` when required output files (e.g., `*.pptx`) are missing on disk, retry transient `429`/`503` failures, log 2-way traces (`worker_output_preview` → `forwarded_reply`), and resume interrupted tasks with one click.
- **Dedicated Workspace Tabs:**
  - **Editor** — CodeMirror editor, breadcrumbs, `Ctrl+F` find, word wrap, copy path, Markdown/Image/PDF preview, and inline **▶ Run** for `.py` files
  - **Agent Hub** — Full-width 24×7 AI agent workspace with live focus bar, elapsed timer, and collapsible step checklist
  - **Python Lab** — Run workspace `.py` scripts or inline Python snippets with CLI args, stdin, stdout/stderr, and isolated `pip install --target pylibs`
  - **Token & Cache** — Persistent SQLite response cache for repeat read-only Ask turns, duplicate `read_file` output deduplication, TTL/budget controls, hit-rate KPIs, daily chart, and per-model breakdown
  - **Auto-Pilot** — Status overview, 2-way trace logs, one-click Resume, and full `/setup` editor
  - **Skills & Memory** — Permanent cross-model SQLite memory + lazy-loaded `SKILL.md` catalog
- **Security & Storage:** All API keys are encrypted with AES-256-GCM in SQLite (`data/aether.db`), optional IDE password lock under **Share**, and one-click SQLite database backups.

## Quick Start

```bash
npm install
cp .env.example .env
npm start
```

Open `http://localhost:26321` (or `http://localhost:26321/setup` to configure the Auto-Pilot Supervisor).

## Requirements
- **Node.js** >= 22 (uses built-in `node:sqlite` `DatabaseSync`; tested on Node `v26.15.1`)
- **Python 3** (optional, required for **Python Lab**; tested on Python `3.13` / `3.14`)
- No global installs required — `node_modules/`, `data/`, `uploads/`, `logs/`, `workspace/`, and `pylibs/` remain strictly inside this folder.

## License
ISC
