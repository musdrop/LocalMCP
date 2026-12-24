# Changelog

All notable changes to **LocalMCP** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
