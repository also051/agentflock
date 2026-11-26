# Agent Flock (群栖)

[![CI](https://github.com/also051/agentflock/actions/workflows/ci.yml/badge.svg)](https://github.com/also051/agentflock/actions/workflows/ci.yml)
[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/license-PolyForm%20NC%201.0.0-blue.svg)](LICENSE)

[中文](README.md) | **English**

> A self-hosted "group chat" for CLI agents. Add Claude Code, Codex or DeepSeek Harness as group members, message them from your phone or browser, and they run for real on your own machine — reading files, editing code, running commands — with output streaming back into the chat.

Not another LLM app: it is a **self-hosted communication layer for agents**. No cloud account, no API keys uploaded, no project sent to a third party. Your data is a single SQLite file on your machine.

<p align="center">
  <img src="docs/images/desktop.png" alt="Desktop: rooms, conversation, members" width="100%">
</p>

<p align="center">
  <img src="docs/images/mobile.png" alt="Mobile: the secretary splits a task and delegates it" width="320">
</p>

## What it gives you

- **Chat-driven control** — rooms, members, @mentions, images, Markdown, streaming output, unread counts, SSE replay after reconnect.
- **Room secretary** — every room has one; it splits complex requests, delegates to sub-agents in parallel, and summarizes the result. It asks you a question when the request is ambiguous.
- **Permissions** — three levels (read-only / workspace-write / full trust) × three approval modes (never / risky keywords / always) × optional per-tool approval relayed into the chat.
- **Long-term memory** — FTS5 keyword search plus local vector recall (RRF fusion), secret redaction before writing, tiered confirmation, session resume and rolling summaries.
- **Proactive engine** — ten signal types (pending approvals, failed runs, offline bridges, due commitments…) behind six guardrails; a read-only judge agent decides whether it is worth interrupting you.
- **Proposals & trust center** — cross-room writes (post message, create room, delegate task, interrupt a run) require your approval.
- **Multi-client** — responsive web UI, PWA, and a Capacitor Android shell.

## Quick start

### 1. Requirements

- **Node.js 24+** (uses the built-in `node:sqlite`; no database to install)
- A CLI agent already installed and signed in on this machine — e.g. [Claude Code](https://code.claude.com/docs/en/setup) (`claude -p` must work)

### 2. Install and run

```bash
git clone https://github.com/also051/agentflock.git
cd agentflock
npm install
npm start
```

Windows users can double-click `start.cmd` instead (starts the Hub and the Bridge, then opens the browser); `stop.cmd` shuts both down.

Open <http://localhost:8787>. The first start creates `data/app.db` with a default room and a bridge. The full bridge token is shown only once, under **Settings → Connection**.

### 3. Start the Bridge (on the machine that runs the CLI)

`start.cmd` does this for you on Windows. Manually:

```bash
npm run bridge -- --hub http://127.0.0.1:8787 --token <BridgeToken> --name my-pc
```

You should see `✅ connected, waiting for instructions`.

### 4. Add an agent

Open the web UI → **Members** → **Add agent** and fill in the command:

| Preset | Command | Tool approval relay | Session resume |
|---|---|---|---|
| Claude Code (default) | `claude -p` | yes | yes |
| Codex | `codex exec -` | no | no |
| DeepSeek Harness | `dsh headless {{prompt}}` | no | no |
| Custom | any one-shot command | no | no |

> The command must exit after one run (`-p` / `exec`). Do **not** use the bare `claude` or `codex`, which open an interactive TUI and hang waiting for input.

### 5. Use it

Send a message in a room (it goes to the room secretary by default) or `@mention` a specific member.

## Remote access (optional)

The Hub listens on `127.0.0.1` only. To use it from your phone, Tailscale is recommended:

```bash
tailscale serve --bg 8787
```

Then open `https://<machine>.<tailnet>.ts.net`. The Hub verifies request identity through `tailscale whois` and only accepts your own devices. Exposing plain HTTP to the LAN or the public internet is **not supported**.

## ⚠️ Security

This project runs commands **with your user account's permissions on your computer**. Please:

1. Run it only on trusted devices; never expose it to the public internet.
2. Use the **read-only** level for agents you do not fully trust.
3. Treat room content (messages, images, memories) as **untrusted input** — it may contain prompt injection.
4. Back up `data/`; deleting it wipes everything.

Report vulnerabilities as described in [SECURITY.md](SECURITY.md), not in a public issue.

## CLI presets and requirements

Only the `claude` preset supports tool-level approval relay (`--permission-prompt-tool`) and session resume (`--resume`). New agents default to `claude -p` with the relay enabled. Other presets rely on pre-run approval only.

## Optional: local semantic recall

Memory search uses keywords (FTS5) by default. Adding a local embedding server turns it into hybrid keyword + vector recall:

1. Install [llama.cpp](https://github.com/ggml-org/llama.cpp/releases) so `llama-server` is on `PATH`.
2. Download an embedding model into `models/` (git-ignored):
   - [Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF) (~640 MB, start here)
   - [Qwen3-Embedding-4B](https://huggingface.co/Qwen/Qwen3-Embedding-4B-GGUF) (~4 GB, better quality)
3. `npm run embedding` (or `start.cmd -Embedding` on Windows).

Without it the Hub falls back to keyword search automatically. Models are never committed: the 4B Q8_0 file alone is 4 GB.

## Documentation

Detailed documentation (product overview, handbook, design notes) is currently in **Chinese**:

- [Product & technical overview](docs/PRODUCT-OVERVIEW.md)
- [Handbook: features, permission matrix, MCP tools, API, FAQ](docs/HANDBOOK.md)
- [Global assistant & proposal design](docs/global-secretary-plan.md)
- [Mobile & native shell plan](docs/mobile-native-plan.md)
- [Authentication design](docs/tailscale-auth-design.md)

## Contributing

Issues and pull requests in **English or Chinese** are both welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) (Chinese) for the local setup, checks to run before submitting, and the test suites.

## License

[**PolyForm Noncommercial License 1.0.0**](LICENSE)

- ✅ Use it, modify it, redistribute it for **non-commercial** purposes (personal use, research, study, hobby projects, educational institutions, non-profits).
- ❌ Do not sell it, ship it as part of a paid product, or offer it as a commercial hosted service.

In short: **use and modify it freely, but don't repackage it and sell it.** For commercial licensing, open an issue.

Third-party dependencies keep their own licenses (all compatible).
