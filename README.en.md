# LocalMCP

[简体中文](README.md) | **English**

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> **Turn your local computer workspace into a public MCP server for Web AI (Gemini / ChatGPT / Claude).**
> Unlock web-chat AI quotas that are normally trapped in the browser — for example, **Google AI Pro** includes both **Antigravity** (which can already work on local workspaces) and a separate **Gemini App (web chat)** quota. LocalMCP lets you put that Gemini App quota to work directly on your local files, codebases, and terminal.

![LocalMCP Web Admin Console](docs/panel.png)

## Why LocalMCP?

Many AI subscription bundles split your usage across separate surfaces, leaving a large **web-chat quota** stuck inside a browser tab with no access to your local machine:

- **The core use case (e.g. Google AI Pro)**: A Google AI Pro subscription gives you two distinct allowances — **Antigravity** (which natively operates on local workspaces) and **Gemini App (web chat)** (which normally cannot touch local files). When you want to make full use of that Gemini App quota for real local engineering work, LocalMCP bridges the gap.
- **Same value for ChatGPT & Claude on the web**: Put your existing ChatGPT Plus/Pro or Claude Free/Pro/Max web connectors to work directly on local repositories without paying extra API bills or copy-pasting code back and forth.

**LocalMCP** keeps it simple:
1. Run one zero-dependency command on your computer to expose a chosen workspace as a **public HTTPS remote MCP server protected by OAuth 2.0** (via built-in tunnels or your own FRP / reverse proxy);
2. Add the URL as a **custom MCP connector in Gemini / ChatGPT / Claude on the web**;
3. Approve access with your local Owner Token, and let your web AI work directly on your machine:
   - Explore project trees, search code, and read any source or documentation file;
   - Make surgical single-file edits or transactional multi-file patches;
   - Run local tests (`npm test`), build scripts, or `git` / `gh` CLI commands (when explicitly switched to `full` mode).

## Key Features

- **Zero External Dependencies**: Pure Node.js ≥ 20 with zero npm dependencies; consistent behavior across Windows, macOS, and Linux.
- **Safe by Default, On-Demand Permissions**: Starts in `readonly` mode with both **workspace path sandboxing** and **sensitive-path filtering** (`.env*`, private keys, `.git`, cloud credentials, and state directory) enabled. Hot-switch between `readonly` / `write` / `full` anytime from the console or CLI; unsafe toggles are never persisted.
- **Control Plane / Data Plane Separation**: The local Web Admin Console is pinned to loopback (`127.0.0.1:18765`), while the MCP server runs independently (`127.0.0.1:8766`). Tunnels and `frpc` forward only the MCP port — the admin panel is never exposed publicly and stays online when you start, stop, or reconfigure MCP.
- **7-View Local Web Admin Console**: Overview, Network & Publishing, Workspace & Tools, Security & Protection, OAuth & Credentials, Logs & Audit, and System & Config — all settings persist to `~/.localmcp/config.json`.
- **Flexible Public Publishing**: Zero-config tunnels out of the box (Cloudflare Quick Tunnel with `localhost.run` SSH fallback), first-class **Tailscale Funnel (free permanent `.ts.net` HTTPS domain)**, and self-hosted FRP / Caddy / Nginx reverse proxies (with OAuth public Origin locking, live config snippet generator, and one-click reachability & isolation self-check).
- **Web-AI-Optimized Toolset (14 Tools)**: Adds batch reading (`read_many_files`), multimodal image inspection (`read_media`), safe read-only Git (`git_inspect`), full command log reader (`read_command_output`), multi-hunk edits, atomic file `move`, and search `contextLines` — backed by strict UTF-8 checks, raw-byte SHA-256 optimistic locking, **automatic pre-write snapshots with one-click rollback**, and optional **local-panel Human-in-the-Loop approval**.
- **Standard MCP + OAuth 2.0**: Built-in OAuth 2.0 server (DCR, PKCE, bilingual consent page, **one-click local Admin Console approval**, per-client `maxMode` permission caps, caller audit attribution, and per-client/global revocation) supporting MCP `2024-11-05` and minimal `2026-07-28` compatibility.

## Documentation

- [Deployment & Reverse Proxy Guide](docs/DEPLOYMENT.md) — Self-hosted FRP (`frpc.toml`), Caddy, Nginx, Cloudflare Tunnel, `localhost.run`, and trust boundaries (Chinese)
- [Architecture Decisions & Roadmap](docs/DECISION.md) — Competitive comparison, design trade-offs, delivered milestones, and backlog (Chinese)
- [Security Model & Policy](SECURITY.md) — Auth, sandbox boundaries, credential storage, and vulnerability reporting
- [Changelog](CHANGELOG.md) — Release history
- [Contributing Guide](CONTRIBUTING.md) — Local development, testing, and PR guidelines

## Quick Start

Requirement: **Node.js ≥ 20**.

```bash
# Clone the repository
git clone https://github.com/musdrop/LocalMCP.git
cd LocalMCP

# (Optional) Register the `localmcp` command globally
npm link
```

Start LocalMCP:

```bash
# 1. Default: start the local Web Admin Console only (MCP on standby, start from UI)
node src/cli.mjs --open

# 2. Start both the Admin Console and the MCP server immediately (alias: --start)
node src/cli.mjs start --workspace . --port 8766 --open

# 3. Pair with self-hosted FRP / reverse proxy and save settings to ~/.localmcp/config.json
node src/cli.mjs start --port 8766 --tunnel external --public-url https://mcp.example.com --save

# 4. Start or stop the MCP server remotely while keeping the Admin Console online
node src/cli.mjs mcp stop
node src/cli.mjs mcp start
```

Upon startup, the terminal prints your local Admin Console URL, Owner Token, and public MCP endpoint:

```text
========================================================================
  LocalMCP v0.3.0 — Local Admin Console + MCP Server
========================================================================
  Admin Console : http://127.0.0.1:18765/panel#token=<Persistent Admin Token>
  Bookmark URL  : http://127.0.0.1:18765/panel (Admin Token persisted)
  Config File   : ~/.localmcp/config.json
  State Dir     : ~/.localmcp
  Workspace     : /path/to/your/repo
  Mode          : readonly (read workspace files only)
  Owner Token   : <48-char hex token>
------------------------------------------------------------------------
  MCP Status    : running (http://127.0.0.1:8766/mcp)
  Local Health  : http://127.0.0.1:8766/health
  Public MCP URL: https://<your-domain-or-tunnel>/mcp (provider: auto)
------------------------------------------------------------------------
  Keep this terminal running; press Ctrl+C for graceful shutdown.
```

## Connect to Web AI (Platform Requirements & Setup)

1. Copy the **Public MCP URL** (ending in `/mcp`) from your terminal or Admin Console.
2. Add it as a custom remote MCP connector in your Web AI platform (requirements below reflect current platform policies and may evolve):

   | Platform | Plan / Account Requirements | Connector Entry | Auth & Notes |
   |---|---|---|---|
   | **Gemini** (`gemini.google.com`) | Eligible **personal Google Accounts (18+)** (work/school Workspace accounts cannot self-add personal custom apps); subject to region, language, and **Keep Activity** settings — availability of `+ Custom` depends on account eligibility | `gemini.google.com/customize/connectors` → **+ Custom** (or Settings → Connected Apps → Add custom app) | Supports HTTPS MCP + OAuth 2.0 Dynamic Client Registration (supported out of the box by LocalMCP); available across web & mobile via `@` |
   | **ChatGPT** (`chatgpt.com`) | **Paid plan required**: **Plus / Pro / Business / Enterprise / Edu** (**not available on Free**); workspace admins must enable connectors on team/enterprise plans | Settings → Connectors → Developer mode → Create custom connector | Supports remote HTTPS MCP + OAuth 2.0 |
   | **Claude** (`claude.ai`) | **All tiers supported**: **Free / Pro / Max / Ultra / Team / Enterprise** (**Free is limited to 1** custom connector; unlimited on Pro/Max+; Owners add org connectors on Team/Enterprise) | Customize → Connectors → **+ Add** → Add custom connector | Supports OAuth (auto-detected / DCR), API key (Bearer or custom header), or no auth; syncs across web, desktop & mobile |

3. Your browser will open LocalMCP's **OAuth Consent Page** (`<public-url>/oauth/authorize`). Either click **One-Click Approve** in the banner of your local Admin Console (no copy-paste required on the same machine), or paste your **Owner Token** and click **Approve Access**.
4. Return to your chat and start working on your local project — e.g. *"Inspect the repository layout and README, fix bug X, and run the test suite."*

> Clients without OAuth support can authenticate with a static token (`Authorization: Bearer <Owner Token>`) or secret path (`https://<domain>/s/<Owner Token>/mcp`).

## Architecture

```text
Web AI (Gemini / ChatGPT / Claude / any Remote MCP Client)
        │  HTTPS  https://<public-domain>/mcp  (OAuth 2.0 Bearer)
        ▼
Public Entry: Tailscale Funnel / Self-hosted FRP / Reverse Proxy or Built-in Tunnel Supervisor (cloudflared / localhost.run SSH)
        │  Forwards Data Plane port ONLY (Control Plane is never exposed)
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  LocalMCP Host (Pure Node >= 20, Zero Dependencies)                  │
│                                                                      │
│  [Control Plane] 127.0.0.1:18765 (Loopback-only)                     │
│   ├─ 7-View Web Admin Console + Live SSE (Strict CSP, zero inline)   │
│   └─ Loopback Admin API (X-LocalMCP-Admin + Same-Origin checks)      │
│                                                                      │
│  [Data Plane] 127.0.0.1:8766 (Independent start/stop/hot-switch)     │
│   ├─ Streamable HTTP MCP (JSON-RPC 2.0) + 14 Tools, Approval & Audit │
│   └─ OAuth 2.0 Server (DCR / PKCE / One-Click / Per-Client Caps)     │
│                                                                      │
│  [Local State Directory] ~/.localmcp/                                │
│   └─ config.json / admin-token.txt / owner-token.txt / oauth.json /  │
│      mcp-audit.jsonl / runtime.json / snapshots/ / tool-output/      │
└──────────────────────────────────────────────────────────────────────┘
```

## Permission Modes & Tools

| Tool | Purpose | `readonly` | `write` | `full` |
|---|---|:--:|:--:|:--:|
| `workspace_info` | Workspace root, active permission mode, available tools, and limits | ✅ | ✅ | ✅ |
| `list_dir` | List directory tree (depth 1–4, max 300 entries, skips `.git` / `node_modules`) | ✅ | ✅ | ✅ |
| `search_files` | Regex/literal search in UTF-8 files (`include`/`exclude`, `filesOnly`, `contextLines`, worker timeout) | ✅ | ✅ | ✅ |
| `find_files` | Find files by path glob or substring (`*.md` matches any depth, worker timeout) | ✅ | ✅ | ✅ |
| `read_file` | Read line ranges (≤800 lines / 64KB, long-line truncation, raw `sha256`) | ✅ | ✅ | ✅ |
| `read_many_files` | Batch-read up to 20 files in one round-trip (shared 128KB–192KB budget) | ✅ | ✅ | ✅ |
| `read_media` | Read workspace images (`.png`/`.jpg`/`.webp`/`.gif`/`.svg`, ≤4MB) as multimodal MCP blocks | ✅ | ✅ | ✅ |
| `get_file_info` | Type, size, mtime, mode, hard links, SHA-256, and `validUtf8` | ✅ | ✅ | ✅ |
| `git_inspect` | Safe read-only Git (`status`/`diff`/`log`/`show`, auto-redacts sensitive files, no shell required) | ✅ | ✅ | ✅ |
| `write_file` | Atomic file create/overwrite with `expectedSha256`, `dryRun`, and pre-write snapshot | ❌ | ✅ | ✅ |
| `edit_file` | Exact replacement supporting single or multi-hunk `edits[]`, `replaceAll`, `dryRun`, per-line EOL | ❌ | ✅ | ✅ |
| `apply_patch` | Transactional multi-file `create`/`replace` (multi-hunk `edits[]`)/`delete`/`move` (incl. binaries, ≤50 ops, rollback) | ❌ | ✅ | ✅ |
| `run_command` | Run shell commands in workspace (16KB head+tail + full spill with `outputId`, abortable from console) | ❌ | ❌ | ✅ |
| `read_command_output` | Read or regex-search full spilled stdout/stderr logs from `run_command` by `outputId` | ❌ | ❌ | ✅ |

- **Strict enforcement**: Disallowed tools are hidden from `tools/list` and rejected server-side; every tool exposes honest MCP `annotations`.
- **Corruption-safe editing**: `edit_file` and `apply_patch` enforce strict UTF-8 decoding (refusing binary/non-UTF-8 files untouched) and preserve BOMs and per-line EOLs (CRLF / LF / mixed).
- **Optimistic concurrency**: Feed the raw-byte `sha256` from `read_file` / `get_file_info` into `expectedSha256` to prevent stale overwrites.
- **Non-blocking search**: `search_files` and `find_files` run in `worker_threads` with strict timeouts so pathological regexes or huge trees never stall MCP or the console.

## Two-Layer Security Protection

| Layer | Default Behavior | Disable at Startup | Runtime Toggle |
|---|---|---|---|
| **Path Sandbox** | Confines file tools strictly to the workspace root (blocks `..`, outside absolute paths, and symlink escapes) | `--no-sandbox` | `localmcp sandbox off\|on` or Admin Console |
| **Sensitive Filter** | Blocks `.git`, `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.localmcp`, `.env*` (allows `.example/.sample/.template`), private keys/certs, credential files, and the LocalMCP state dir; blocks Windows ADS, reserved names, and trailing dots/spaces | `--allow-sensitive` (**includes state dir**) | `localmcp sensitive off\|on` or Admin Console |

Both layers operate independently. Turning either off displays prominent warnings and **is never persisted** across restarts. See [SECURITY.md](SECURITY.md) for the full threat model and boundaries.

## CLI Reference

| Command | Description |
|---|---|
| `localmcp [options]` / `localmcp panel` | Default: start the local Web Admin Console only (MCP on standby) |
| `localmcp start [options]` / `localmcp --start` | Start the Admin Console and immediately start the MCP server |
| `localmcp daemon <start\|stop\|status\|logs>` | Run the Admin Console + MCP server detached in the background |
| `localmcp mcp <start\|stop\|restart>` | Control the MCP server inside a running LocalMCP host |
| `localmcp pause` / `resume` / `kill` | Pause/resume MCP without dropping tunnels, or trigger emergency Kill Switch |
| `localmcp status [--json]` | Show live panel port, MCP status, workspace, mode, tools, and public URL |
| `localmcp use [dir]` | Hot-switch workspace root and save to `config.json` (supports `~/...`) |
| `localmcp mode <readonly\|write\|full> [--ttl <min>]` | Hot-switch permission mode (optional `--ttl` auto-reverts to `readonly`) |
| `localmcp sandbox <on\|off>` / `localmcp sensitive <on\|off>` | Session-only toggle for either protection layer (never persisted; supports `--ttl`) |
| `localmcp reconnect` | Force an immediate reconnect of the managed tunnel |
| `localmcp doctor [--json]` | Run environment, config, state directory, and instance health checks |
| `localmcp help` / `localmcp version` | Show help / version |

## Testing

```bash
# Run 80 offline automated tests (on Windows: 79 pass + 1 POSIX-only skip)
npm test

# End-to-end public tunnel smoke test (requires internet, excluded from npm test)
node test/manual-tunnel-smoke.mjs
```

## Project Layout

```text
src/
  cli.mjs            # CLI entry point and subcommands
  host.mjs           # Decoupled Control Plane & Data Plane host + FRP self-check
  config.mjs         # Persistent config.json, validation, config generator & admin-token.txt
  app.mjs            # Compatibility entry (exports startLocalMcpHost & legacy startLocalMcp)
  server.mjs         # Streamable HTTP MCP router (incl. 2026-07-28 minimal compat) & auth
  tools.mjs          # 14 workspace tools, 2-layer protection, atomic writes, approval & audit
  snapshots.mjs      # Bounded pre-write snapshots & conflict-checked one-click rollback
  oauth.mjs          # Zero-dependency OAuth 2.0 server (Origin lock, one-click approval, client caps)
  tunnel.mjs         # cloudflared, Tailscale Funnel, and localhost.run SSH tunnel managers
  supervisor.mjs     # Tunnel supervisor (health check, exponential backoff, manual reconnect)
  admin.mjs          # Loopback-only Admin API & strict-CSP static asset server
  ui/                # 7-view zero-dependency Web Admin Console frontend
  panel.mjs          # Legacy single-file embedded panel
  runtime.mjs        # runtime.json local session state
  client.mjs         # Loopback Admin API client for CLI subcommands
  search-worker.mjs  # worker_threads entry for search_files / find_files
test/                # Automated test suite + manual tunnel smoke test
docs/                # Deployment guide, architecture decisions & console screenshot
```

## Credits & License

- Originally extracted and hardened from [startGalway/gemini-bridge](https://github.com/startGalway/gemini-bridge) (MIT); see [NOTICE](NOTICE) for details.
- Design research informed by [wsbridge-mcp](https://github.com/RolinShmily/wsbridge-mcp), [gemini-local-agent-mcp](https://github.com/SumitaRinku/gemini-local-agent-mcp), [Aura](https://github.com/XRSec/Aura), and [gemini-local-mcp](https://github.com/Isaac-ingrid/gemini-local-mcp) (ideas reimplemented independently with no copied source code).
- Released under the [MIT License](LICENSE).
