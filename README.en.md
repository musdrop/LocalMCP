# LocalMCP

[简体中文](README.md) | **English**

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![CI](https://github.com/musdrop/LocalMCP/actions/workflows/ci.yml/badge.svg)](https://github.com/musdrop/LocalMCP/actions/workflows/ci.yml)
[![License MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

LocalMCP is a zero-dependency local MCP gateway and admin console built on Node.js 20 and later. It exposes local `stdio` or `Streamable HTTP` MCP servers over HTTPS with OAuth 2.0 (DCR + PKCE), parallel slot routing, approvals, and audit logging. It also includes a bundled 14-tool workspace kernel and an optional DeepSeek Harness (DSH) plugin in `dsh-plugin/`.

![LocalMCP Web Admin Console](docs/panel.png)

## Capabilities

- **Zero external dependencies** Pure Node.js 20+ with no npm dependencies on Windows, macOS, and Linux
- **Separated control and data planes** The Web Admin Console is pinned to loopback (default `127.0.0.1:18765`), while the MCP server runs independently (default `127.0.0.1:8766`) and only the MCP port is forwarded
- **External MCP proxy and parallel slots** Proxy external `Streamable HTTP` and `stdio` MCP servers with `${ENV_VAR}` and `${ENV_VAR:-default}` expansion, `stderr` diagnostics, and crash backoff restarts, mount up to 16 parallel routing slots at `/r/<slot>/mcp` (excess slots are rejected instead of truncated), and export client JSON
- **Gateway governance** Protocol-level read-only guardrail (`readOnlyOnly`), client annotation policies (`upstream`, `relax_non_destructive`, `force_readonly_hint`, plus main and per-slot `readOnlyHintTools` allowlists), per-tool toggles, local real-time approvals, per-client `maxMode` caps, slot-filterable audit logs, and a kill switch
- **Flexible publishing** Supports Cloudflare Quick and Named Tunnels, `localhost.run` SSH, Tailscale Funnel, and self-hosted FRP, Caddy, or Nginx reverse proxies with OAuth public Origin locking, config generators, and reachability and isolation checks
- **Standard MCP and OAuth 2.0** Built-in OAuth 2.0 (DCR + PKCE + RFC 9728 path-scoped discovery) with local Admin Console approval or Owner Token approval on the consent page, supporting MCP `2024-11-05` and minimal `2026-07-28` compatibility
- **Bundled workspace kernel** Provides 14 file, search, read-only Git, and shell tools, defaulting to `readonly` with a path sandbox, sensitive-path filtering, raw-byte SHA-256 optimistic locking, and pre-write snapshot rollback
- **Optional DSH plugin** `dsh-plugin/` binds each DSH session one-to-one with a Gemini Web chat over Chrome CDP, syncs context in both directions, uploads images, and exposes session tools through a loopback bridge MCP

## Documentation

- [Deployment and Reverse Proxy Guide](docs/DEPLOYMENT.md) Self-hosted FRP (`frpc.toml`), Caddy, Nginx, Tailscale Funnel, Cloudflare Tunnel, `localhost.run`, and trust boundaries (Chinese)
- [Architecture Decisions and Roadmap](docs/DECISION.md) Comparison, trade-offs, delivered milestones, and backlog (Chinese)
- [DSH Plugin Guide](dsh-plugin/README.md) Install optional `dsh-plugin/`, bind web chats, and configure the connector (Chinese)
- [DSH Plugin Details (English)](dsh-plugin/docs/DETAIL.md) and [Sync V2](dsh-plugin/docs/SYNC-V2.md) Sync guards, reply recovery, and troubleshooting
- [Security Model and Policy](SECURITY.md) Auth, sandbox boundaries, credential storage, and vulnerability reporting
- [Changelog](CHANGELOG.md) Release history
- [Contributing Guide](CONTRIBUTING.md) Local development, testing, and PR guidelines

## Quick Start

The gateway requires **Node.js 20 or later**. Run it directly from a checkout. For the optional DSH plugin, the host must also provide a global `WebSocket` for Chrome debugging, as in Node.js 22 or later.

```bash
git clone https://github.com/musdrop/LocalMCP.git
cd LocalMCP
node src/cli.mjs --open
```

This opens only the local Admin Console. Review the workspace, kernel, permissions and publishing settings first. To use the `localmcp` command globally, run `npm link` from the checkout.

### Other ways to start

Pick one command below. If the console is already running, start MCP there or press `Ctrl+C` before running a new command.

```bash
# Listen on loopback, disable managed tunnels and set the built-in main workspace to read-only
node src/cli.mjs start --host 127.0.0.1 --no-tunnel --read-only

# Use the configured provider (auto may open a public tunnel)
node src/cli.mjs start --workspace . --port 8766 --open

# Use self-hosted FRP or a reverse proxy and save the configuration
node src/cli.mjs start --port 8766 --tunnel external --public-url https://mcp.example.com --save
```

`start`, `--start`, and `daemon start` without `--panel-only` use the configured publishing provider. The default `auto` tries Cloudflare Quick Tunnel and falls back to `localhost.run` when `ssh` is available. `--no-tunnel` leaves independently managed proxies running. `--read-only` applies to the built-in main workspace. Check each existing slot and external kernel separately.

The following example shows startup with MCP running. The Admin Console URL and Owner Token are sensitive. Keep the terminal output out of chats and support tickets.

```text
========================================================================
  LocalMCP v0.4.0 — Local Admin Console + MCP Server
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

### Long-running hosts and recovery

The console times out a status request after 8 seconds and retries with delays from 2 to 30 seconds. Verify the result of a timed-out write before repeating it. The console checks the host when the tab becomes visible and reconnects after 60 seconds of stream silence. Browsers with Web Locks share a limit of three live streams per origin. Additional visible tabs poll every 10 seconds. Hidden tabs release their streams.

For optional automatic recovery, choose one command below. Regular startup remains unchanged.

```bash
# Start just the console, then enable MCP from the UI
node src/cli.mjs --watchdog --open

# Start MCP with the configured publishing provider, which may expose it publicly
node src/cli.mjs start --watchdog

# Run in the background and use daemon stop to shut down
node src/cli.mjs daemon start --watchdog
```

The supervisor checks the child over IPC every 10 seconds. It terminates an unresponsive child after about 60 seconds without a reply and also recovers unexpected failures after startup. It allows up to three restarts per 10 minutes. A forced restart interrupts in-flight calls and clients may need to reconnect. The supervisor never replays tool calls. Only the console restarts when MCP was stopped, paused, subject to the kill switch, or the previous configuration cannot be verified. Recovery skips temporary privilege increases. Press `Ctrl+C` or run `node src/cli.mjs daemon stop` to shut down.

Run diagnostics under System and Configuration to inspect memory, event loop delay, connections, request times and slow stream disconnects. The state directory contains `reliability.jsonl` for slow requests, errors and event loop stalls, and `watchdog.jsonl` for recovery events. Each rotates at about 1 MiB and retains one previous file. These records contain only timestamps, event categories and numeric measurements. Keep full `status --json` output private because it includes credentials.

## Connect to Web AI

1. Copy the public MCP URL from the terminal or Admin Console (ending in `/mcp`, or `/r/<slot>/mcp` for a parallel slot).
2. Add a custom connector in a Web AI client that supports remote Streamable HTTP MCP and OAuth 2.0. Account eligibility, subscription tiers, and connector limits follow each platform's current policy.

| Platform | Connector Entry | Auth and Notes |
|---|---|---|
| Gemini (`gemini.google.com`) | `gemini.google.com/customize/connectors` → **+ Custom** (or Settings → Connected Apps) | Supports HTTPS MCP and OAuth 2.0 dynamic client registration, eligibility depends on account type, region, language, and `Keep Activity` |
| ChatGPT (`chatgpt.com`) | Settings → Connectors → Developer mode → Create custom connector | Supports remote HTTPS MCP and OAuth 2.0, plan requirements and org policies follow current platform rules |
| Claude (`claude.ai`) | Customize → Connectors → **+ Add** → Add custom connector | Supports OAuth, API key, or no auth, tier availability and connector limits follow current platform rules |

3. When your browser opens the LocalMCP OAuth consent page (`<public-url>/oauth/authorize`), approve access in either of two ways.
   - **Local Admin Console approval** Open the local Web Admin Console on the same machine and click **One-Click Approve** on the pending authorization card
   - **Owner Token on the consent page** Paste the 48-character Owner Token from the terminal, `owner-token.txt`, or the Admin Console into the consent page and approve
4. Clients without OAuth can use `Authorization: Bearer <Owner Token>` or the secret path `https://<domain>/s/<Owner Token>/mcp` (`?token=` is recommended only for local debugging). Never use `--no-auth` when exposed publicly.

## Architecture

```text
Web AI (Gemini / ChatGPT / Claude / other remote MCP clients)
        │  HTTPS  https://<public-domain>/mcp or /r/<slot>/mcp (OAuth 2.0 Bearer)
        ▼
Public Entry  Tailscale Funnel / Self-hosted FRP or reverse proxy (external) / Built-in tunnel supervisor (cloudflared / localhost.run SSH)
        │  Forwards data-plane MCP port ONLY (never forward Admin Console, CDP, or DSH bridge)
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  LocalMCP Host (Pure Node.js >= 20, zero dependencies)               │
│                                                                      │
│  [Control Plane] 127.0.0.1:18765 (Loopback only)                     │
│   ├─ 7-view Web Admin Console (strict CSP, zero inline assets)       │
│   └─ Loopback Admin API (X-LocalMCP-Admin + Same-Origin checks)      │
│                                                                      │
│  [Data Plane] 127.0.0.1:8766 (Independent start, stop, and restart)  │
│   ├─ Streamable HTTP MCP (JSON-RPC 2.0) + 14 tools or external proxy │
│   ├─ Parallel routing slots /r/<slot>/mcp (max 16, rejects excess)   │
│   └─ OAuth 2.0 server (DCR / PKCE / Admin approval / Owner Token)    │
│                                                                      │
│  [Local State Directory] ~/.localmcp/                                │
│   └─ config.json / admin-token.txt / owner-token.txt / oauth.json /  │
│      mcp-audit.jsonl / runtime.json / snapshots/ / tool-output/      │
└──────────────────────────────────────────────────────────────────────┘
```

## Permission Modes and Bundled Tools

| Tool | Purpose | `readonly` | `write` | `full` |
|---|---|:--:|:--:|:--:|
| `workspace_info` | Workspace root, active permission mode, available tools, and limits | ✅ | ✅ | ✅ |
| `list_dir` | List directory tree (depth 1–4, max 300 entries, skips `.git` and `node_modules`) | ✅ | ✅ | ✅ |
| `search_files` | Regex or literal search in UTF-8 files (`include`/`exclude`, `filesOnly`, `contextLines`, worker timeout) | ✅ | ✅ | ✅ |
| `find_files` | Find files by path glob or substring (`*.md` matches any depth, worker timeout) | ✅ | ✅ | ✅ |
| `read_file` | Read line ranges (up to 800 lines or 64KB, long-line truncation, raw `sha256`) | ✅ | ✅ | ✅ |
| `read_many_files` | Batch-read up to 20 files in one call (shared 128KB–192KB budget) | ✅ | ✅ | ✅ |
| `read_media` | Read workspace images (`.png`/`.jpg`/`.webp`/`.gif`/`.svg`, up to 4MB) as multimodal blocks | ✅ | ✅ | ✅ |
| `get_file_info` | File type, size, mtime, mode, hard links, SHA-256, and `validUtf8` | ✅ | ✅ | ✅ |
| `git_inspect` | Read-only Git inspection (`status`/`diff`/`log`/`show`, auto-redacts sensitive files, no `full` mode needed) | ✅ | ✅ | ✅ |
| `write_file` | Atomic file create or overwrite with `expectedSha256`, `dryRun`, and pre-write snapshot | ❌ | ✅ | ✅ |
| `edit_file` | Exact replacement supporting single or multi-hunk `edits[]`, `replaceAll`, `dryRun`, and per-line EOL preservation | ❌ | ✅ | ✅ |
| `apply_patch` | Multi-file `create`/`replace` (with `edits[]`)/`delete`/`move` (including binaries, up to 50 ops, rollback on error) | ❌ | ✅ | ✅ |
| `run_command` | Run shell commands in the workspace (16KB head and tail per stream plus full spill via `outputId`, abortable from console) | ❌ | ❌ | ✅ |
| `read_command_output` | Read or regex-search full spilled stdout/stderr logs from `run_command` by `outputId` | ❌ | ❌ | ✅ |

- **Strict enforcement** Disallowed tools are hidden from `tools/list` and rejected server-side, and every tool exposes honest MCP `annotations`
- **Safe text editing** `edit_file` and `apply_patch` enforce strict UTF-8 decoding (refusing binary or non-UTF-8 files untouched) and preserve BOMs and untouched line endings
- **Optimistic concurrency** Pass raw-byte `sha256` from `read_file` or `get_file_info` as `expectedSha256` to prevent stale overwrites
- **Non-blocking search** `search_files` and `find_files` run in `worker_threads` with timeouts

## Security Protection and Boundaries

| Layer | Default Behavior | Disable at Startup | Runtime Toggle |
|---|---|---|---|
| Path sandbox | Confines file tools strictly to the workspace root (blocks `..`, outside absolute paths, and symlink escapes) | `--no-sandbox` | `localmcp sandbox off\|on` or Admin Console |
| Sensitive filter | Blocks `.git`, `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.localmcp`, `.env*` (allows `.example`/`.sample`/`.template`), private keys and certs, credential files, and the state dir, plus Windows ADS, reserved names, and trailing dots/spaces | `--allow-sensitive` (includes state dir) | `localmcp sensitive off\|on` or Admin Console |

Both layers operate independently. Disabling either layer is strictly session-only and never persisted across restarts, and both support `--ttl` auto-revert.

Keep these boundaries in mind. See [SECURITY.md](SECURITY.md) for details.

- **Command execution** `run_command` is available only in `full` mode and runs with your OS privileges. Use a container or a restricted account for stronger isolation
- **External kernels** Review commands, arguments, headers and destinations before importing. Built-in workspace path checks do not constrain upstream tools. The read-only filter relies on the upstream `readOnlyHint` declaration
- **Credential storage** `owner-token.txt`, `admin-token.txt`, and `runtime.json` are written with mode `0600`, while `oauth.json` is currently stored in plaintext protected by state-directory permissions, so never share or commit the state directory
- **Port isolation** Forward only the data-plane MCP port, and never expose the Chrome CDP port, the DSH loopback bridge port (default `19876`), or the LocalMCP Admin Console port (default `18765`)
- **Public auth** Never pass `--no-auth` when exposing LocalMCP publicly

## CLI Reference

These commands match the help output in `src/cli.mjs`.

| Command | Description |
|---|---|
| `localmcp [panel-options]` / `localmcp panel [panel-options]` | Default, start the local Web Admin Console only (MCP stays on standby) |
| `localmcp start [start-options]` / `localmcp --start` | Start the Admin Console and MCP immediately (may open a public tunnel when provider is `auto`) |
| `localmcp daemon <start\|stop\|status\|logs>` | Run detached in the background (`start` launches MCP by default, add `--panel-only` for console only) |
| `localmcp mcp <start\|stop\|restart>` | Start, stop, or restart MCP inside a running host |
| `localmcp pause` / `resume` / `kill` | Pause or resume MCP without dropping managed tunnels, or trigger the kill switch |
| `localmcp status [--json]` | Show panel port, MCP state, public URL, workspace, and mode |
| `localmcp use [dir]` | Hot-switch the workspace root and save to `config.json` |
| `localmcp mode <readonly\|write\|full> [--ttl <min>]` | Hot-switch permission mode (optional `--ttl` reverts to `readonly`) |
| `localmcp sandbox <on\|off> [--ttl <min>]` | Session-only toggle for the path sandbox (never persisted) |
| `localmcp sensitive <on\|off> [--ttl <min>]` | Session-only toggle for sensitive-path filtering (never persisted) |
| `localmcp reconnect` | Request an immediate reconnect of the managed tunnel |
| `localmcp import <mcp.json> [--config <file>] [--overwrite] [--dry-run] [--json]` | Import Cursor, Claude, or VS Code `mcpServers` JSON as parallel slots |
| `localmcp autostart <on\|off\|status> [--panel-only] [--json]` | Manage user-level login autostart (Windows Registry, macOS LaunchAgent, or Linux systemd user service) |
| `localmcp doctor [--json]` | Check Node, workspace, config, state dir, running instance, and tunnel tools |
| `localmcp help` / `localmcp version` | Show help or version |

Common flags include `--start`, `--panel-port <port>`, `--config <file>`, `--state-dir <dir>`, `--open`, `--save`, `-w`/`--workspace <dir>`, `--host <addr>`, `--port <port>`, `--read-only`, `--allow-write`, `--allow-shell`, `--allow-sensitive`, `--no-sandbox`, `--no-auth`, `--no-tunnel`, `--tunnel <auto|external|tailscale|quick|named|ssh|none>`, `--ttl <min>`, `--panel-only`, `--public-url <url>`, `--tunnel-token <token>`, and `--no-download`.

### Slot imports and autostart

- Use `--config <file>` to target a specific config file, `--dry-run` to preview without writing, `--overwrite` to replace matching slot IDs, and `--json` for structured output
- Up to **16 parallel routing slots** are supported, and exceeding 16 is rejected with an error instead of silently dropping routes
- A running host reloads only the saved slots when its configuration path matches. Temporary permissions stay in memory. Use `--json` to check `configPath`, `totalSlots` and `hotReloaded`. Restart older hosts when idle if they cannot reload the slots

`localmcp autostart on` registers a user-level login entry that runs `daemon start`. It starts MCP automatically by default, or only the local Admin Console when `--panel-only` is passed.

## Optional DSH Plugin and Parallel Slots

Beyond the bundled workspace kernel, LocalMCP can proxy external MCP servers or pair with the optional `dsh-plugin/` to expose DSH session tools to Gemini Web.

1. **Install the plugin and prepare the browser** In DSH, choose **Plugins → Add plugin** and select `dsh-plugin/`. Launch the dedicated Chrome window, sign in to Gemini, and refresh models. The built-in Session Tool Bridge MCP listens on loopback only (default `http://127.0.0.1:19876/mcp`) and forwards tool calls without syncing chat history. See [Sync V2](dsh-plugin/docs/SYNC-V2.md) for sync and recovery behavior.
2. **Choose one connection mode**
   - **Main kernel (`/mcp`)** In the LocalMCP Admin Console under Kernel and Tools → External HTTP MCP Kernel, auto-read the local DSH bridge credentials, test the connection, save, and start or restart MCP. The public endpoint is `https://<public-domain>/mcp`
   - **Parallel routing slot (for example `/r/dsh/mcp`)** Keep the default `/mcp` workspace kernel and mount a slot with ID `dsh` pointing at the loopback bridge URL and token. Its public endpoint is `https://<public-domain>/r/dsh/mcp`, sharing the same tunnel and RFC 9728 path-scoped OAuth discovery
3. **Approval and Gemini connector** Under Security and Protection, you can delegate approval to the upstream kernel to avoid duplicate prompts with DSH. Add the public HTTPS URL in Gemini Connectors under the exact name **`LocalMCP`** and complete OAuth authorization.
4. **Web `@LocalMCP` and session routing** DSH re-attaches `@LocalMCP` on each message and refuses to submit if the connector cannot be selected. Bound sessions expose tools automatically, with up to 5 active sessions (activity within 24 hours) shown read-only. Dormant sessions stay callable by historical alias or ID and wake on use, while bindings are removed on new web chat, unbind, session deletion, or after 30 days of inactivity. When multiple sessions are active, pass `dsh_session` (omitting it is rejected with candidates listed).
5. **Never forward internal ports** Publish only the LocalMCP data-plane port. Do not forward the Chrome CDP debugging port, the DSH bridge port (default `19876`), or the LocalMCP Admin Console port (default `18765`).

To publish other `stdio` or HTTP MCP servers (such as Playwright, databases, or extra workspace folders), paste `mcpServers` / `servers` JSON in the Admin Console or run `localmcp import`.

## Testing

```bash
# Run the automated tests in a source checkout
npm test

# Check syntax, both packages, links and entry points, then run the tests
npm run check
```

The distributed archives contain runtime files and documentation. The public tunnel test is opt-in. See [Contributing](CONTRIBUTING.md).

## Project Layout

```text
src/
  cli.mjs            # CLI entry point and subcommands
  host.mjs           # Separated control and data plane host plus reachability self-check
  config.mjs         # Persistent config.json, strict validation (MAX_SLOTS = 16), and admin-token.txt
  app.mjs            # Compatibility entry (exports startLocalMcpHost and legacy startLocalMcp)
  server.mjs         # Streamable HTTP MCP router (incl. minimal 2026-07-28 compat) and auth
  tools.mjs          # 14 workspace tools facade, 2-layer protection, atomic writes, and approvals
  tools/             # Tool schemas (definitions), shared rules (common), and audit helpers (audit)
  kernel.mjs         # Pluggable external MCP kernel (Streamable HTTP/SSE and Stdio plus governance)
  autostart.mjs      # Cross-platform user-level autostart manager (Windows / macOS / Linux)
  snapshots.mjs      # Bounded pre-write snapshots and conflict-checked rollback
  oauth.mjs          # Zero-dependency OAuth 2.0 server (DCR / PKCE / Admin approval / Owner Token)
  tunnel.mjs         # cloudflared, Tailscale Funnel, and localhost.run SSH tunnel managers
  supervisor.mjs     # Tunnel supervisor (health check, exponential backoff, manual reconnect)
  admin.mjs          # Loopback-only Admin API and strict-CSP static asset server
  ui/                # 7-view zero-dependency Web Admin Console frontend (incl. mcp-json.js)
  runtime.mjs        # runtime.json local session state
  client.mjs         # Loopback Admin API client for CLI subcommands
  search-worker.mjs  # worker_threads entry for search_files and find_files
dsh-plugin/          # Optional Gemini Web Native For DSH plugin and Session Tool Bridge MCP
test/                # Automated test suite and manual tunnel smoke test
docs/                # Deployment guide, architecture decisions, and console screenshot
```

## Credits and License

- Originally derived from [startGalway/gemini-bridge](https://github.com/startGalway/gemini-bridge) (MIT), see [NOTICE](NOTICE) for changes
- Design research informed by [wsbridge-mcp](https://github.com/RolinShmily/wsbridge-mcp), [gemini-local-agent-mcp](https://github.com/SumitaRinku/gemini-local-agent-mcp), [Aura](https://github.com/XRSec/Aura), and [gemini-local-mcp](https://github.com/Isaac-ingrid/gemini-local-mcp) (ideas reimplemented independently)
- Released under the [MIT License](LICENSE)
