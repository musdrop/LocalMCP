# LocalMCP

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> 零依赖的本地 Workspace MCP 服务与独立 Web 管理后台。支持内置 OAuth 2.0 授权与多种公网发布方式（自建 FRP / 反向代理 / Cloudflare Tunnel / SSH 隧道），把公网地址填进 Gemini / ChatGPT / Claude 的自定义 MCP 连接器，即可安全读写工作区文件或执行命令。

![LocalMCP 本地管理后台](docs/panel.png)

## 核心特性

- **零外部依赖**：纯 Node.js ≥ 20 原生实现，无任何 npm 依赖，Windows / macOS / Linux 跨平台行为一致。
- **控制面 / 数据面物理分离**：本地 Web 管理后台固定监听本机回环（默认 `127.0.0.1:18765`），数据面 MCP 服务独立监听（默认 `127.0.0.1:8766`）；公网隧道或 `frpc` 仅转发 MCP 端口，管理后台永不暴露公网，且改端口、启停或重启 MCP 时后台不断线。
- **默认安全、两层保护独立可控**：默认以 `readonly` 只读模式启动，同时开启「工作区路径沙箱」与「敏感路径过滤」（自动屏蔽 `.env*`、私钥、`.git`、云凭据与状态目录）；两层保护均可按需显式关闭，且不安全关闭状态不持久化。
- **多视图本地管理后台**：内置 7 大页面（总览、网络与公网发布、工作区与工具、安全与防护、OAuth 与凭证、日志与审计、系统与配置），采用零依赖原生 ES Modules 与严格 CSP，内置 `frpc.toml` / Caddy / Nginx 参考配置生成器与一键穿透隔离自检。
- **配置持久化**：端口、工作区、权限模式、单工具开关、安全规则、公网发布方式与 OAuth 有效期统一保存在 `~/.localmcp/config.json`，本地管理令牌持久化于 `admin-token.txt`。
- **灵活的公网发布**：一等支持外部自建 FRP / 反向代理（不托管 `frpc`，支持锁定 OAuth 公网 Origin），同时内置 Cloudflare Quick/Named Tunnel、`localhost.run` SSH 回退以及仅本机模式。
- **克制而可靠的工具集**：10 个高频工作区工具，具备严格 UTF-8 校验、raw-byte SHA-256 乐观锁、原子写、批量补丁失败自动回滚，以及 worker 线程超时搜索/查找。
- **协议向前兼容**：完整保留 MCP `2024-11-05` 行为，并实现 `2026-07-28` 最小兼容（`server/discover`、`resultType`、缓存提示与诚实的工具 `annotations`）。

## 文档导航

- [公网发布与反向代理指南](docs/DEPLOYMENT.md) — 自建 FRP (`frpc.toml`)、Caddy、Nginx、Cloudflare Tunnel 与 `localhost.run` 详细配置及信任边界
- [架构决策与路线图](docs/DECISION.md) — 同类项目对比、架构取舍、已落地能力与 Backlog
- [安全模型与漏洞报告](SECURITY.md) — 认证授权、沙箱边界、凭据存储与安全上报流程
- [更新日志](CHANGELOG.md) — 版本演进记录
- [贡献指南](CONTRIBUTING.md) — 本地开发、测试与 PR 规范

## 快速开始

前置条件：**Node.js ≥ 20**。

```bash
# 克隆仓库
git clone https://github.com/musdrop/LocalMCP.git
cd LocalMCP

# （可选）全局注册 localmcp 命令
npm link
```

启动方式：

```bash
# 1. 默认模式：仅启动本地 Web 管理后台（MCP 待机，可在页面内配置并启动）
node src/cli.mjs --open

# 2. 直接启动管理后台 + MCP 服务（等价于 node src/cli.mjs --start）
node src/cli.mjs start --workspace . --port 8766 --open

# 3. 搭配外部自建 FRP / 反向代理，并保存配置到 ~/.localmcp/config.json
node src/cli.mjs start --port 8766 --tunnel external --public-url https://mcp.example.com --save

# 4. 远程控制运行中实例的 MCP 启停（管理后台保持在线）
node src/cli.mjs mcp stop
node src/cli.mjs mcp start
```

启动后终端会打印管理后台地址、Owner Token 与 MCP 接入信息：

```text
========================================================================
  LocalMCP v0.2.1 — 本地管理后台 + MCP 服务
========================================================================
  管理后台    : http://127.0.0.1:18765/panel#token=<持久化 Admin Token>
  收藏夹地址  : http://127.0.0.1:18765/panel（Admin Token 已持久化保存）
  配置文件    : ~/.localmcp/config.json
  状态目录    : ~/.localmcp
  工作区      : /path/to/your/repo
  权限模式    : readonly（仅读取工作区内文件）
  Owner Token : <48 位十六进制令牌>
------------------------------------------------------------------------
  MCP 状态    : 运行中 (http://127.0.0.1:8766/mcp)
  本地健康    : http://127.0.0.1:8766/health
  公网 MCP URL: https://<你的域名或随机隧道>/mcp（发布方式: auto）
------------------------------------------------------------------------
  保持本终端运行；按 Ctrl+C 优雅关闭 MCP 服务与管理后台。
```

## 连接到网页 AI

1. 复制终端或管理后台里的 **公网 MCP 地址**（以 `/mcp` 结尾）。
2. 在支持标准「远程 MCP（Streamable HTTP + OAuth 2.0）」的 AI 平台中新建自定义连接器并填入该地址：

   | 平台 | 连接器入口（参考） |
   |---|---|
   | **Gemini** | 设置 → Connected Apps → 添加自定义应用 |
   | **ChatGPT** | Settings → Connectors → Developer mode → Create custom connector |
   | **Claude** | Settings → Connectors → Add custom connector |

3. 浏览器会自动跳转至 **OAuth 同意页**（`<公网地址>/oauth/authorize`），展示客户端名称、Redirect URI、Scope 与 PKCE 信息。确认无误后粘贴 **Owner Token** 并点击 **Approve Access**。
4. 授权完成后回到对话即可让 AI 直接查看或操作当前工作区。

> 不支持 OAuth 的客户端可使用静态令牌：`Authorization: Bearer <Owner Token>`，或秘密路径 `https://<域名>/s/<Owner Token>/mcp`（`?token=` 仅建议本机调试使用）。

## 系统架构

```text
网页 AI（Gemini / ChatGPT / Claude / 其他远程 MCP 客户端）
        │  HTTPS  https://<公网域名>/mcp  （OAuth 2.0 Bearer）
        ▼
公网入口：外部自建 FRP / 反代（推荐）或内置隧道监督器（cloudflared / localhost.run SSH）
        │  仅转发数据面端口（管理面永不暴露公网）
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  LocalMCP Host（纯 Node ≥ 20，零依赖）                                │
│                                                                      │
│  [控制面] 127.0.0.1:18765（强制回环）                                  │
│   ├─ 7 视图本地 Web 管理后台（严格 CSP，零内联脚本/样式）               │
│   └─ 回环 Admin API（需 X-LocalMCP-Admin + 同源校验）                 │
│                                                                      │
│  [数据面] 127.0.0.1:8766（可独立启停 / 热切换 / 重启）                 │
│   ├─ Streamable HTTP MCP（JSON-RPC 2.0）+ 10 个工作区工具与审计        │
│   └─ OAuth 2.0 授权服务器（动态注册 / PKCE / 同意页 / 吊销 / Origin 锁定）│
│                                                                      │
│  [本地状态目录] ~/.localmcp/                                          │
│   └─ config.json / admin-token.txt / owner-token.txt / oauth.json /  │
│      mcp-audit.jsonl / runtime.json / tool-output/                   │
└──────────────────────────────────────────────────────────────────────┘
```

## 权限模式与工具集

| 工具 | 作用 | `readonly` | `write` | `full` |
|---|---|:--:|:--:|:--:|
| `workspace_info` | 返回工作区根目录、权限模式、可用工具清单与各项上限 | ✅ | ✅ | ✅ |
| `list_dir` | 列出目录树（深度 1–4，上限 300 条，自动跳过 `.git` / `node_modules`） | ✅ | ✅ | ✅ |
| `search_files` | 搜索 UTF-8 文本（正则/字面量、`include`/`exclude`、`filesOnly`，worker 超时保护） | ✅ | ✅ | ✅ |
| `find_files` | 按路径 glob 或子串查找文件（`*.md` 匹配任意深度，worker 超时保护） | ✅ | ✅ | ✅ |
| `read_file` | 按行读取（≤800 行 / 64KB，超长行截断；返回 raw-byte `sha256` 与截断原因） | ✅ | ✅ | ✅ |
| `get_file_info` | 返回文件类型、大小、mtime、权限、硬链接数、SHA-256 与 `validUtf8` 标志 | ✅ | ✅ | ✅ |
| `write_file` | 创建/覆写文件（原子写，支持 `expectedSha256` 乐观锁） | ❌ | ✅ | ✅ |
| `edit_file` | 精确文本替换（默认要求唯一匹配；支持 `replaceAll`、`dryRun` 与逐行 EOL 保留） | ❌ | ✅ | ✅ |
| `apply_patch` | 多文件 `create`/`replace`/`delete`（≤50 项，先全量校验，失败自动回滚，`dryRun`） | ❌ | ✅ | ✅ |
| `run_command` | 在工作区执行 Shell 命令（头尾各 16KB 输出 + 完整输出落盘，超时终止整个进程树） | ❌ | ❌ | ✅ |

关键工程保障：
- **严格隔离**：未授权工具不会出现在 `tools/list` 中，直接调用也会被服务端拒绝；所有工具均提供诚实的 MCP `annotations`。
- **不损坏文件**：`edit_file` / `apply_patch` 采用严格 UTF-8 解码，非 UTF-8 / 二进制文件直接报错且不改动原字节；BOM 与未触碰行的换行符（CRLF / LF / 混合）原样保留。
- **乐观锁防并发覆盖**：`read_file` / `get_file_info` 返回的 raw-byte `sha256` 可直接传入写入/编辑/补丁工具的 `expectedSha256`。
- **不阻塞事件循环**：`search_files` / `find_files` 在 `worker_threads` 中执行并带超时控制，病态正则或超大目录不会拖垮 MCP 与管理后台。

## 两层安全保护

| 保护层 | 默认行为 | 启动参数关闭 | 运行期热切换 |
|---|---|---|---|
| **工作区路径沙箱** | 文件工具严格限制在当前工作区内，拦截 `..`、绝对路径及符号链接逃逸 | `--no-sandbox` | `localmcp sandbox off\|on`、管理后台开关 |
| **敏感路径过滤** | 拦截 `.git` `.ssh` `.gnupg` `.aws` `.kube` `.docker` `.localmcp`、`.env*`（放行 `.example/.sample/.template`）、私钥/证书/密钥库、凭据文件及状态目录；Windows 额外拦截 ADS、保留设备名与尾随点/空格 | `--allow-sensitive`（**含状态目录**） | `localmcp sensitive off\|on`、管理后台开关 |

两层保护相互独立；显式关闭属于高风险模式，终端与管理后台均会醒目提示，且关闭状态**不持久化**，重启后自动恢复默认开启。更多安全细节请阅读 [SECURITY.md](SECURITY.md)。

## CLI 命令速查

| 命令 | 说明 |
|---|---|
| `localmcp [选项]` / `localmcp panel` | 默认命令：仅启动本地 Web 管理后台（MCP 处于待机） |
| `localmcp start [选项]` / `localmcp --start` | 启动管理后台并立即拉起 MCP 服务 |
| `localmcp mcp <start\|stop\|restart>` | 远程启停或重启后台中的 MCP 服务 |
| `localmcp status [--json]` | 查看实例实时状态（面板端口、MCP 状态、工作区、模式、公网地址） |
| `localmcp use [目录]` | 热切换工作区并持久化至 `config.json`（支持 `~/xxx`） |
| `localmcp mode <readonly\|write\|full>` | 热切换权限模式 |
| `localmcp sandbox <on\|off>` / `localmcp sensitive <on\|off>` | 运行期开关两层安全保护 |
| `localmcp reconnect` | 立即重连内置托管隧道 |
| `localmcp doctor [--json]` | 环境与运行实例一键自检 |
| `localmcp help` / `localmcp version` | 查看帮助 / 版本号 |

常用参数：`--panel-port <端口>`（默认 `18765`）、`--port <端口>`（默认 `8766`）、`--host <地址>`、`-w/--workspace <目录>`、`--config <路径>`、`--save`、`--read-only` / `--allow-write` / `--allow-shell`、`--tunnel <external\|auto\|quick\|named\|ssh\|none>`、`--public-url <url>`、`--tunnel-token <token>`、`--state-dir <目录>`、`--no-sandbox`、`--allow-sensitive`、`--no-auth`、`--no-tunnel`、`--no-download`、`--open`。

## 测试与验证

```bash
# 运行 74 项离线自动化测试（Windows：73 通过 + 1 项 POSIX 专属跳过）
npm test

# 真实公网隧道端到端冒烟测试（需联网，不随 npm test 运行）
node test/manual-tunnel-smoke.mjs
```

## 目录结构

```text
src/
  cli.mjs            # 命令行入口与子命令调度
  host.mjs           # 控制面（面板）与数据面（MCP Runtime）分离宿主 + 穿透自检
  config.mjs         # config.json 持久化、校验、配置生成器与持久化 admin-token.txt
  app.mjs            # 兼容入口（导出 startLocalMcpHost 及旧版 startLocalMcp）
  server.mjs         # Streamable HTTP MCP 路由（含 2026-07-28 最小兼容）与鉴权
  tools.mjs          # 10 个工作区工具、双层防护、原子写、SHA-256 乐观锁与审计
  oauth.mjs          # 零依赖 OAuth 2.0 授权服务器（Origin 锁定、客户端管理与吊销）
  tunnel.mjs         # cloudflared 与 localhost.run SSH 隧道管理器
  supervisor.mjs     # 隧道监督器（存活探测、指数退避重试、手动重连）
  admin.mjs          # 控制面回环 Admin API 与严格 CSP 静态资源路由
  ui/                # 7 视图零依赖 Web 管理后台前端
  panel.mjs          # 兼容旧嵌入式模式的单文件管理面板
  runtime.mjs        # runtime.json 本地运行会话管理
  client.mjs         # CLI 使用的回环 Admin API 客户端
  search-worker.mjs  # search_files / find_files 的 worker_threads 入口
test/                # 自动化测试套件 + 端到端冒烟测试
docs/                # 部署指南、架构决策文档与界面截图
```

## 致谢与许可证

- 最初派生自 [startGalway/gemini-bridge](https://github.com/startGalway/gemini-bridge)（MIT），完整变更说明见 [NOTICE](NOTICE)。
- 设计调研参考了 [wsbridge-mcp](https://github.com/RolinShmily/wsbridge-mcp)、[gemini-local-agent-mcp](https://github.com/SumitaRinku/gemini-local-agent-mcp)、[Aura](https://github.com/XRSec/Aura)、[gemini-local-mcp](https://github.com/Isaac-ingrid/gemini-local-mcp)（仅借鉴设计思路，所有代码均独立实现）。
- 本项目基于 [MIT License](LICENSE) 开源。
