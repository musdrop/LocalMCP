# Changelog

All notable changes to **LocalMCP** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Gemini Web Native For DSH / DSH 原生 Gemini Web 会话 (`dsh-plugin` v0.3.0)

- Added native Gemini Web models in DSH with dynamic discovery, live model selector refresh, consistent **Auto** / **Current** badges, 1:1 web chat binding, and bidirectional context sync over Chrome CDP (including `/gemini cdp sync`).
- Added two native CDP image paths: pasted images travel with the message, and `read_image` displays a calm queued-image indicator before uploading images in order after the current reply.
- Split browser control, sync, model routing, and session management into separate modules. The Session Tool Bridge MCP now forwards only DSH session tools, with per-session routing, live native tool cards, and hardened RPC validation (`updateSettings` added to `rpc-contract.js`).
- Hardened backend reliability, sync fidelity, and security boundaries: extracted `cdp/composer.js`; fixed active-turn/replayCache/abort-listener leaks, `CDP_TIMEOUT` stop handling, post-tool premature cutoff, multi-panel body extraction, real Chromium `NodeList` `<ol>` numbering, and multi-account `/u/N/` tab matching; fixed virtual-scroll `SyncLedger` tail-anchor logical indices, deferred `pull_before_push` ledger commits, post-compaction cross-model sync, XML envelope escaping & section budgeting; added loopback `Host`/`Origin`/`Content-Type` and CDP WebSocket loopback guards, unauthenticated `/health` redaction, fail-closed `targetHasTool`, `ctx.agents.withInitiator` attribution, `llm/models-updated` emission, and `workspace/session-deleted` cleanup.
- Upgraded Client UI for full DSH platform compliance and dark-mode fidelity: removed internal `@deepseek-ai/dsh-client-ui-primitives` import, adopted plugin-owned accessible `DshTooltip` backed by `useDocumentPortal`, standardized strictly on the 14 canonical `--dsw-alias-*` / `--dsw-specific-*` theme tokens, replaced 4 independent pollers with a single adaptive `BridgeStateStore` (`2.5s / 6s / 20s`, visibility-aware, in-flight deduplication, optional `pluginChanges` pause), and added accurate `cdpAction` feedback with indeterminate progress bars.
- Streamlined UI surfaces with full bilingual (`ctx.locale` `zh` / `en`) support and accessibility polish (WAI-ARIA tabs, semantic dock toggle button, coarse-pointer touch rules): context-aware Gemini sparkle header toggle, slim blank-session onboarding bar, collapsed divergence alert strip, focused 2-tab dock (**Chat** / **Sessions** + **Settings ↗**), slimmed **Settings → Models** footer card, collapsed **Advanced settings** (`cdpUrl`, `mcpMentionName`, `port`, `chromeBin`, `chromeProfileDir`) in **Plugins → Gemini Web Native For DSH**, plus native `plugins.detail.badge` and `plugins.bundle.activation` slots.
- Added English `dsh-plugin/docs/DETAIL.md` and Chinese `dsh-plugin/docs/DETAIL.zh.md` with matching `locale/en.json` and `locale/zh.json` pointers, and added `./package.json` export plus `@deepseek-ai/dsh-client-locale` inject entry in `dsh-plugin/package.json`.
- Fixed a race between web chat write-back and an active DSH turn, sibling session state desync on alias rename, and clipboard copy error notice tones.
- Reworked Session Tool Bridge exposure to follow the 1:1 Gemini Web chat binding automatically: no manual attach/remove/default/rename switches; active bound sessions (within 24h, max 5 LRU) appear in the read-only list; dormant sessions stay callable by historical `dsh_session` alias/ID and wake on use; bindings with no activity for 30 days or on new web chat/unbind/session deletion are removed automatically; omitted `dsh_session` is rejected when multiple sessions are active; switching to a native model keeps the web chat and tools linked with an in-conversation status hint.
- Fixed `@LocalMCP` disappearing when `mcpMentionName` was left at its default empty setting (now falls back to `LocalMCP`), and made DSH-originated messages re-attach the `@LocalMCP` mention on every turn so Gemini Web connector drops self-heal automatically (the `<dsh-session-binding>` block stays first-bound-only).

## [0.4.0] - 2026-12-25

### Added
- **Pluggable MCP Kernel architecture (`src/kernel.mjs`)**: LocalMCP remains an out-of-the-box local workspace MCP server by default (`kernel.type = 'builtin'`), while also supporting external **Streamable HTTP** (`json` & `text/event-stream` SSE) and **Stdio** MCP upstreams with zero external dependencies.
- **Multi-slot parallel routing (`/r/<slot>/mcp`) & per-slot tool governance**: Hot-mount up to 16 independent built-in/HTTP/Stdio MCP slots behind one tunnel with RFC 9728 path-scoped OAuth discovery, per-slot tool catalog inspection (`GET /api/slots/:id/tools`), search/filter toggles, and `readOnlyHintTools` allowlists (`src/ui/views/slots.js`).
- **Stdio diagnostics & resilience**: Capture rolling `recentStderr` tail lines for Stdio upstreams and automatically reconnect crashed Stdio servers with bounded exponential backoff (`1s → 2s → 4s → ... → 30s`).
- **One-click client JSON import & export**:
  - Paste standard Cursor / Claude Desktop / VS Code `mcpServers` JSON in the Admin Console or run `localmcp import <mcp.json> [--overwrite] [--dry-run] [--json]` from CLI.
  - Export live LocalMCP slots as ready-to-paste `mcpServers` JSON in the Admin Console (`buildClientExportJson`).
- **Runtime `${ENV_VAR}` & `${ENV_VAR:-default}` placeholder expansion**: Reference host environment variables safely in external HTTP/Stdio configs (`url`, `bearerToken`, `headers`, `command`, `args`, `cwd`, `env`); `sanitizeConfigForExport` preserves pure `${VAR}` placeholders while still redacting literal secrets.
- **Cross-platform user autostart (`src/autostart.mjs`)**: Zero-dependency `localmcp autostart <on|off|status> [--panel-only] [--json]` supporting Windows Registry (`HKCU\...\Run`), macOS LaunchAgent (`~/Library/LaunchAgents`), and Linux `systemd --user`.
- **Slot-tagged audit logs**: Every audit record now tags `slotId` (`main` or slot ID), with `GET /api/audit?slot=<id>` filtering and a Slot filter dropdown + badge in the Logs & Audit view.
- **Layered Gateway vs Kernel-Native Governance**:
  - Gateway-wide controls (`readOnlyOnly` via `annotations.readOnlyHint`, dynamic per-tool toggles, optional LocalMCP HITL approval with `'upstream'` delegation mode to prevent double popups with DSH, unified JSONL audit, live abort, and Kill Switch) work across every kernel.
  - Built-in workspace-only protections (path sandbox, sensitive file filter, pre-write snapshots, blocked command rules) automatically hide when running an external kernel so no misleading controls appear.
  - Added `POST /api/kernel/test` (live upstream handshake & tool preview) and `POST /api/kernel/refresh` endpoints, plus quick presets for DSH Session Bridge and `dsh --profile cua-mcp`.
- **Bundled DeepSeek Harness plugin (`dsh-plugin/`, `localmcp-dsh-session-bridge`)**:
  - Zero-dependency, installable DSH Host + Client bundle that exposes an active DSH session's live tools (`ctx.tools.getAll` + `ctx.tools.execute` with image attachment forwarding) over a loopback Streamable HTTP MCP endpoint (`127.0.0.1:19876/mcp`).
  - Multi-session shared pool with `session_info`, `session_handoff`, `session_history`, and `session_sync` bidirectional handoff plus composer quick-toggle UI and one-click credential detection (`GET /api/dsh/detect`).
- **Cross-platform CI matrix (`.github/workflows/ci.yml`)**: Automated Node 20/22 tests on Ubuntu, Windows, and macOS plus syntax, CLI, and `npm pack --dry-run` smoke checks.

### Changed
- Removed legacy single-file `src/panel.mjs`; `/panel` now always serves the modular strict-CSP Admin Console (`src/ui/index.html`).
- Split `src/tools.mjs` into cohesive submodules under `src/tools/` (`common.mjs`, `definitions.mjs`, `audit.mjs`) while keeping `src/tools.mjs` as a 100%-compatible facade.

## [0.3.0] - 2026-12-25

### Added
- **Expanded Web-AI-friendly toolset (10 → 14 tools)**:
  - `read_many_files`: batch-read up to 20 files in a single round-trip with a shared byte budget (128KB–192KB).
  - `git_inspect`: read-only Git `status`/`diff`/`log`/`show` across all modes with automatic sensitive-path redaction and flag-injection guards.
  - `read_media`: multimodal image reading (`.png`/`.jpg`/`.webp`/`.gif`/`.svg`, ≤4MB) returning standard MCP `image` content blocks.
  - `read_command_output`: read or regex-search full spilled `run_command` logs by `outputId`, with automatic `tool-output/` disk pruning.
- **Enhanced editing & search ergonomics**: `edit_file` supports multi-hunk `edits[]`, `apply_patch` supports multi-hunk `replace.edits[]` and atomic `move` (text & binary), and `search_files` supports `contextLines` (0–5).
- **Pre-write snapshots & one-click rollback** (`src/snapshots.mjs`): automatic bounded pre-mutation backups with external-conflict detection and one-click restore in the Admin Panel.
- **Human-in-the-Loop local approval & live SSE monitoring**: optional `shell`/`mutations` approval queue with full unified Diff / command preview and rejection feedback; SSE event stream (`GET /api/events`) pushing live in-flight tool calls with per-call abort buttons.
- **Pause without dropping tunnels & Kill Switch**: `POST /api/mcp/pause` / `resume` keeps managed random tunnel URLs intact; Kill Switch aborts in-flight tasks, pauses MCP, rejects pending approvals, and drops back to `readonly`.
- **OAuth UX & multi-client governance**: bilingual consent page (`Accept-Language`), one-click local Admin Panel approval (no 48-char Owner Token copy-paste on the same machine), per-client `maxMode` caps, and caller attribution in `mcp-audit.jsonl`.
- **Tailscale Funnel publishing & CLI daemon mode**: built-in `tailscale` tunnel provider for free permanent `.ts.net` HTTPS domains; `localmcp daemon <start|stop|status|logs>`, `pause`/`resume`/`kill`, and `--ttl <minutes>` auto-revert support.
- **Admin Console ergonomics**: color-coded expandable audit Diff & command output viewer, local visual Folder Picker (`GET /api/fs/dirs`), interactive Overview mode/TTL/workspace quick switchers, Web AI connector shortcuts, and dynamic `initialize` instructions + Starter Prompt generator.

### Fixed
- Aligned default `publishing.provider` in `src/config.mjs` to `'auto'` to match the documented zero-config out-of-the-box flow.
- Enforced the documented security invariant that disabling path sandbox or sensitive-path filtering is strictly session-only and never persisted to `config.json`.

## [0.2.1] - 2026-12-24

### Added
- **Control Plane / Data Plane separation** (`src/host.mjs`): the local-only Web Admin Panel listens on `127.0.0.1:18765` while the MCP Data Plane runs independently on `127.0.0.1:8766` and can be started, stopped, or restarted without disconnecting the console.
- **Persistent configuration** (`src/config.mjs`): ports, workspace, permission mode, per-tool toggles, security rules, external FRP/public URL, and OAuth TTLs persist to `~/.localmcp/config.json`; Admin Token persists in `admin-token.txt`.
- **7-view zero-dependency Web Admin Console** (`src/ui/`): Overview, Network & Publishing, Workspace & Tools, Security & Protection, OAuth & Credentials, Logs & Audit, and System & Config, with strict CSP (`script-src 'self'`, `style-src 'self'`).
- **First-class external FRP / reverse-proxy support**: `external` tunnel mode, OAuth public Origin locking, live `frpc.toml` / Caddy / Nginx snippet generator, and one-click public reachability & admin-isolation self-check.
- **CLI lifecycle controls**: `localmcp` now defaults to panel-only standby; added `localmcp start`, `localmcp --start`, and `localmcp mcp <start|stop|restart>`.

### Changed
- Standardized the package and product identity to **LocalMCP** (`package.json` name updated to `localmcp`).
- Reorganized documentation with dedicated [Deployment Guide](docs/DEPLOYMENT.md), [Security Policy](SECURITY.md), [Contributing Guide](CONTRIBUTING.md), and CI workflow.

## [0.2.0] - 2026-12-24

### Added
- Two independent, runtime-toggleable protection layers: **workspace path sandbox** and **sensitive-path filter** (including state directory protection and Windows ADS / reserved device name blocking).
- Expanded toolset to 10 workspace tools: added `find_files`, `get_file_info`, and transactional `apply_patch` (pre-validation, rollback on failure, `dryRun`).
- Strict UTF-8 editing, raw-byte SHA-256 optimistic locking across read/write/edit/patch, per-line EOL preservation, and worker-thread timeout isolation for `search_files` and `find_files`.
- Minimal MCP `2026-07-28` compatibility (`server/discover`, `resultType`, cache hints) and honest MCP tool `annotations`.
- Tunnel supervisor with exponential backoff auto-reconnect, `localhost.run` SSH fallback, and CLI subcommands (`status`, `use`, `mode`, `sandbox`, `sensitive`, `reconnect`, `doctor`).

## [0.1.0] - 2026-12-23

### Added
- Initial standalone extraction from `startGalway/gemini-bridge` (MIT) with zero npm dependencies on Node.js ≥ 20.
- Streamable HTTP MCP server, built-in OAuth 2.0 (dynamic client registration, PKCE, Owner Token consent page), Cloudflare Tunnel integration, and three permission modes (`readonly` / `write` / `full`).
