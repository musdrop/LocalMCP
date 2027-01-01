# Changelog

All notable changes to **LocalMCP** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### LocalMCP gateway

- Added panel loading and recovery states, bounded retries, idle stream detection and connection sharing limits across visible tabs. Stalled writes are never replayed automatically.
- Removed system probes from status requests, moved audit writes to a worker and cached unchanged OAuth data. Slow event streams now disconnect before queues grow too large, and completed calls leave the activity list promptly.
- Added runtime diagnostics, rotating incident logs and an opt-in `--watchdog` supervisor for foreground and background hosts. Recovery respects pauses, stops and emergency shutdowns.
- Fixed `localmcp import --config` so the preview, saved file and JSON summary use the same resolved path. A matching host reloads only the saved routes, keeping temporary permissions and other launch overrides off disk.
- Unified the routing limit at 16 slots. Loading, saving or importing too many routes now fails before any can be dropped. Replacing an existing route does not use another slot.
- Updated the three DSH setup actions to replace the URL and token together, clear previous HTTP headers and preserve edits made during detection. Failed detection leaves the form unchanged.
- Moved inline panel styles into the CSP-compatible stylesheet and configured the Nginx template for long-lived HTTP responses without buffering.
- Added `npm run check` to verify JavaScript syntax, CLI and plugin entries, package contents, documentation links, versions and licenses before running the test suites. The standalone plugin now ships its MIT license.

### Gemini Web Native For DSH / DSH 原生 Gemini Web 会话 (`dsh-plugin` v0.3.0)

- Unified send, wait and recovery checks. Background sync leaves manually held input in the queue. Unbinding invalidates pending starts and stale sync callbacks, including when a session reopens with the same chat URL.
- Separated submission from reply streaming and isolated panel actions from rendering. Cross-model history skips passive developer snapshots and repeated copies of the same runtime notice while preserving user input, active notices and summaries.
- Removed seven legacy manual-sharing RPCs from the DSH service. External callers should use `unbindCdpSession` to remove a binding. The standalone bridge retains its manual API. Switching the binding store clears temporary access grants.
- Fixed a false history warning when Gemini filled an empty tool response after a verified image follow-up. The plugin records the missing fingerprint once and keeps the saved final answer unchanged.
- Shortened the repeated tool routing hint. Calls from one submission share an identifier, and follow-ups get a fresh one. Untagged calls already running at interruption now delay recovery until they finish without entering the reply log.
- Made the entire Gemini Web summary clickable. Its arrow shows the open state and each action works independently. A hidden dock now shows elapsed time in the session header when space permits. Opening the dock brings the stage, timer and **Stop waiting locally** together on the summary. Recovery and sync alerts remain visible.
- Added read-only progress checks after an interrupted or timed-out reply. **Resume receiving** opens a live preview. **Recover reply** verifies the original question, web response, tool activity and local history before saving a reply on request.
- Scoped bridge calls to individual submissions. Verified calls that missed native cards appear in a collapsed log under the recovered reply. Arguments, output and error text stay out of the log and the log stays out of model context.
- Fixed the recurring `@LocalMCP` setup reminder. The plugin remembers real connector checks per browser, account slot and connector name, hides the first-use prompt for bound chats and still checks every send.
- Fixed an interruption after a tool call when the user changed reasoning levels during a long Gemini Web reply. The current reply keeps its original settings and the next question uses the latest verified choice. **Recover reply** can now recognize earlier deliveries interrupted by this DSH validation error.
- Paused queued retries when a bound Gemini tab stops responding or a model check cannot finish. A recovered tab or ordinary sync no longer sends the whole backlog. Keep one message in the DSH queue and confirm it, or remove them all.
- Added automatic recovery for frozen and discarded Gemini tabs before sending. The plugin first tries to restore the original tab in the background and may bring it to the front once. A single new message continues after account, chat, draft and history checks. Passive checks never switch tabs.
- Preserved the selected reasoning level when a check times out. Recovering a reply never repeats a submission.
- Fixed model checks leaving the Gemini picker open when Chrome keeps the editor focused in a hidden window. The plugin verifies the selection and closes the matching popover with its own button.
- Changed the prompt format to version 3. Before upgrading, verify outstanding deliveries, resolve queued retries and sync web turns you want to keep in DSH. Unbind only chats that use the old format. Both sides retain their history. The plugin no longer parses legacy tags.
- Added distinct modes for full system replacements, named patches and numbered continuations, with shorter tags for history, notices, steering and attachments.
- Fixed queued messages getting stuck after a cancelled or failed check. A web draft still blocks sending even when new replies were imported successfully.
- Reduced repeated system instructions when switching models. With a confirmed baseline, the plugin can send just the added, changed or retired sections. It tracks section hashes and resumes oversized updates across turns.
- Fixed stale system instructions after web forks, reordered sections and interrupted updates. Late confirmations now check the original delivery state before advancing it.
- Removed duplicate system prompts and repeated runtime notices. New notices in confirmed exchanges no longer resend the question and answer. Long questions can defer a continuation without spending a send attempt. Continued notices include attachment references only in the first part.
- Added automatic cleanup for background Gemini chat tabs opened by the plugin. The default idle time is 10 minutes with a soft limit of 5 tabs. Cleanup protects drafts and unsynced work, keeps bindings and reopens the original chat on the next send. Both settings are available under Advanced settings.
- Verified reloads restart the idle timer. Switching away from a chat and back protects the tab from cleanup. When several tabs show the same chat, the plugin checks the account and prefers its own tab for sync, sending, focus and reconnection.
- Fixed first sends failing when the editor loads before the model menu. After a failed check, a manual retry can reuse the same session’s unchanged, empty tab for five minutes. The plugin still verifies the selected model before sending.
- Added native Gemini Web model discovery and per-account reasoning levels in DSH. An explicit selection must match the web page before submission. Titles and summaries can use a separate model or a temporary tab.
- Added one-to-one web chat bindings, incremental context receipts and [Sync V2](dsh-plugin/docs/SYNC-V2.md). Web imports now use host-managed turns and survive reopening. The plugin checks for drafts, revisions, diverged chats, missing history and late replies before continuing.
- Preserved queued inputs across reloads with their original provider and chat binding. Recovering an answer or unlocking an uncertain delivery leaves manually held inputs paused. A successful manual sync can resume eligible input.
- Added separate idle timeouts for replies and post-tool waits, live progress, **Stop waiting locally** and verified **Recover reply** actions. Fixed duplicate text after streaming edits and premature completion after tool calls.
- Pasted images travel with the message. Images read by tools are queued and verified as a batch before a follow-up. Failed follow-ups can be attached once to a later message after review.
- Added verified migration of dedicated Chrome profiles, including delayed moves while the browser is open, cancellation and retry. Restricted CDP and the session bridge to loopback and redacted unauthenticated health responses.
- Session tools follow web bindings and show live results in DSH. Multiple active sessions require an explicit `dsh_session`. Dormant bindings remain callable until unbound or expired. Each outgoing message reselects the configured connector, which defaults to `@LocalMCP`.
- Split browser, synchronization, model and host logic into separate modules. Added shared status polling, bilingual setup and recovery guidance, a session panel, settings and [English](dsh-plugin/docs/DETAIL.md) and [Chinese](dsh-plugin/docs/DETAIL.zh.md) plugin details.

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
