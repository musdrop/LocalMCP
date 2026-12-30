# LocalMCP

**简体中文** | [English](README.en.md)

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![CI](https://github.com/musdrop/LocalMCP/actions/workflows/ci.yml/badge.svg)](https://github.com/musdrop/LocalMCP/actions/workflows/ci.yml)
[![License MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

LocalMCP 是零依赖的本地 MCP 公网网关与管理面板，基于 Node.js 20 及以上版本原生实现。它可以把本机 `stdio` 或 `Streamable HTTP` MCP 服务发布为带 OAuth 2.0（DCR + PKCE）、多槽位并行路由、审批与审计日志的 HTTPS 端点，同时内置 14 个本地工作区工具，并提供可选的 DeepSeek Harness（DSH）插件目录 `dsh-plugin/`。

![LocalMCP 本地管理后台](docs/panel.png)

## 主要能力

- **零外部依赖** 纯 Node.js 20+ 实现，无 npm 依赖，支持 Windows、macOS 与 Linux
- **控制面与数据面分离** 本地 Web 管理后台强制绑定回环地址（默认 `127.0.0.1:18765`），MCP 服务独立监听（默认 `127.0.0.1:8766`），公网仅转发 MCP 端口
- **外部 MCP 代理与并行插槽** 支持挂载外部 `Streamable HTTP` 与 `stdio` MCP（支持 `${ENV_VAR}` 与 `${ENV_VAR:-default}` 环境变量展开、`stderr` 诊断与崩溃退避重启），最多支持 16 个并行路由插槽（`/r/<slot>/mcp`，超出直接拒绝而不会静默截断），支持导出客户端配置 JSON
- **统一网关治理** 支持协议级只读护栏（`readOnlyOnly`）、客户端注解策略（`upstream`、`relax_non_destructive`、`force_readonly_hint` 与主内核或分槽位 `readOnlyHintTools` 白名单）、单工具开关、本地面板实时审批、按客户端最高权限上限（`maxMode`）、按槽位筛选审计日志与一键熔断
- **灵活发布方式** 支持 Cloudflare Quick/Named Tunnel、`localhost.run` SSH、Tailscale Funnel 以及自建 FRP、Caddy 或 Nginx 反向代理，内置 OAuth 公网 Origin 锁定、配置生成与穿透隔离自检
- **标准 MCP 与 OAuth 2.0** 内置 OAuth 2.0（DCR + PKCE + RFC 9728 路径级发现），支持本机后台一键审批或在同意页使用 Owner Token，兼容 MCP `2024-11-05` 与 `2026-07-28` 最小特性集
- **内置本地工作区内核** 提供 14 个文件、搜索、只读 Git 与命令工具，默认 `readonly` 模式，带路径沙箱、敏感路径过滤、raw-byte SHA-256 乐观锁与写前自动快照回滚
- **可选 DSH 插件** `dsh-plugin/` 可在 DSH 中一对一绑定 Gemini Web 对话、双向同步上下文、上传图片，并通过本机回环桥接 MCP 暴露会话工具

## 文档导航

- [公网发布与反向代理指南](docs/DEPLOYMENT.md) 自建 FRP（`frpc.toml`）、Caddy、Nginx、Tailscale Funnel、Cloudflare Tunnel 与 `localhost.run` 配置及信任边界
- [架构决策与路线图](docs/DECISION.md) 同类项目对比、架构取舍、已落地能力与待办项
- [DSH 插件说明](dsh-plugin/README.md) 安装可选 `dsh-plugin/`、绑定网页对话与配置连接器
- [DSH 插件中文详情](dsh-plugin/docs/DETAIL.zh.md) 与[同步 V2 说明](dsh-plugin/docs/SYNC-V2.md) 同步保护、找回回复与故障处理
- [安全模型与漏洞报告](SECURITY.md) 认证授权、沙箱边界、凭据存储与上报方式
- [更新日志](CHANGELOG.md) 版本演进记录
- [贡献指南](CONTRIBUTING.md) 本地开发、测试与 PR 规范

## 快速开始

网关需要 **Node.js 20 或更高版本**。从源码目录直接运行即可。使用 DSH 插件时，宿主的 Chrome 调试连接还需要全局 `WebSocket`（如 Node.js 22 及以上）。

```bash
git clone https://github.com/musdrop/LocalMCP.git
cd LocalMCP
node src/cli.mjs --open
```

这条命令只启动本地管理后台。先核对工作区、内核、权限和发布方式。希望直接使用 `localmcp` 命令时，可在源码目录执行 `npm link`。

### 其他启动方式

以下命令任选一条。若上面的面板仍在运行，可直接在面板内操作，或按 `Ctrl+C` 退出后再从命令行启动。

```bash
# 仅回环监听，关闭托管隧道，内置主工作区只读
node src/cli.mjs start --host 127.0.0.1 --no-tunnel --read-only

# 使用已配置的发布方式，默认 auto 可能建立公网隧道
node src/cli.mjs start --workspace . --port 8766 --open

# 使用自建 FRP 或反向代理并保存配置
node src/cli.mjs start --port 8766 --tunnel external --public-url https://mcp.example.com --save
```

`start`、`--start` 与不带 `--panel-only` 的 `daemon start` 使用配置中的发布方式。默认 `auto` 先尝试 Cloudflare Quick Tunnel，失败且本机存在 `ssh` 时回退至 `localhost.run`。`--no-tunnel` 无法关闭独立运行的反向代理。`--read-only` 只设置内置主工作区，已有插槽和外部内核需单独核对权限。

下面是启动 MCP 后的示例。管理后台链接与 Owner Token 都是敏感信息，请勿把终端输出发到聊天或工单。

```text
========================================================================
  LocalMCP v0.4.0 — 本地管理后台 + MCP 服务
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

### 长时间运行与故障恢复

管理页读取状态超过 8 秒会提示重试，自动重试间隔从 2 秒逐步增加到 30 秒。写操作超时后，请先核实结果再决定是否重试。切回管理页时会重新核验状态，实时推送静默 60 秒会重连。支持 Web Locks 的浏览器中，同一来源最多维持 3 条实时连接，其他可见页面每 10 秒查询一次状态，隐藏页面释放连接。

需要在主进程卡住时自动恢复，可选用以下任一命令。默认启动方式保持不变。

```bash
# 只启动管理页，在页面内按需开启 MCP
node src/cli.mjs --watchdog --open

# 按当前发布配置同时启动 MCP，可能对公网开放
node src/cli.mjs start --watchdog

# 后台运行，使用 daemon stop 停止
node src/cli.mjs daemon start --watchdog
```

守护进程每 10 秒通过进程间通信检查一次子进程。子进程约 60 秒未应答时会被强制终止，已就绪的服务异常退出也会尝试恢复。10 分钟内最多自动重启 3 次。强制重启会中断在途调用，网页 AI 可能需要重连。守护进程不会重放工具调用。MCP 已停止、已暂停、已熔断或无法核实配置一致时，仅恢复管理页。临时提权参数不会重新执行。手动退出请按 `Ctrl+C` 或运行 `node src/cli.mjs daemon stop`。

在「系统与配置」运行自检可查看内存、事件循环延迟、管理和 MCP 连接数、请求耗时及推送积压断开次数。状态目录下的 `reliability.jsonl` 记录慢请求、异常和事件循环停顿，`watchdog.jsonl` 记录守护进程的恢复动作。两份日志各达到约 1 MiB 时轮转，分别保留一份旧文件。记录仅含事件类别、时间和数值，不包含网址、令牌或请求正文。完整的 `status --json` 输出仍含凭据，请勿直接分享。

## 连接到网页 AI

1. 复制终端或管理后台里的公网 MCP 地址（以 `/mcp` 结尾，或并行槽位 `/r/<slot>/mcp`）。
2. 在支持远程 Streamable HTTP MCP 与 OAuth 2.0 的平台新建自定义连接器。各平台的账号资格、订阅档位与数量限制均以平台当前政策为准。

| 平台 | 连接器入口 | 认证与备注 |
|---|---|---|
| Gemini（`gemini.google.com`） | `gemini.google.com/customize/connectors` → **+ Custom**（或设置中的 Connected Apps） | 支持 HTTPS MCP 与 OAuth 2.0 动态客户端注册，资格受账号类型、地区、语言与 `Keep Activity` 设置影响 |
| ChatGPT（`chatgpt.com`） | Settings → Connectors → Developer mode → Create custom connector | 支持远程 HTTPS MCP 与 OAuth 2.0，订阅要求与组织权限以平台当前政策为准 |
| Claude（`claude.ai`） | Customize → Connectors → **+ Add** → Add custom connector | 支持 OAuth、API Key 或无认证，不同账号档位的能力与数量限制以平台当前政策为准 |

3. 浏览器打开 LocalMCP 的 OAuth 同意页（`<公网地址>/oauth/authorize`）后，可选择以下任一方式批准访问。
   - **本机后台审批** 在同一台机器打开本地 Web 管理后台，点击顶部授权请求卡片中的 **一键批准**
   - **同意页使用 Owner Token** 在 OAuth 同意页粘贴终端输出、`owner-token.txt` 或管理后台复制的 48 位 Owner Token，再点击批准授权
4. 不支持 OAuth 的客户端可使用静态令牌 `Authorization: Bearer <Owner Token>`，或秘密路径 `https://<域名>/s/<Owner Token>/mcp`（`?token=` 仅建议本机调试）。公网暴露时切勿使用 `--no-auth`。

## 系统架构

```text
网页 AI（Gemini / ChatGPT / Claude / 其他远程 MCP 客户端）
        │  HTTPS  https://<公网域名>/mcp 或 /r/<slot>/mcp（OAuth 2.0 Bearer）
        ▼
公网入口  Tailscale Funnel / 自建 FRP 或反代（external）/ 内置隧道监督器（cloudflared / localhost.run SSH）
        │  仅转发数据面 MCP 端口（管理面、CDP 与 DSH 桥接端口禁止暴露公网）
        ▼
┌──────────────────────────────────────────────────────────────────────┐
│  LocalMCP Host（纯 Node.js >= 20，零依赖）                            │
│                                                                      │
│  [控制面] 127.0.0.1:18765（强制回环）                                  │
│   ├─ 7 视图本地 Web 管理后台（严格 CSP，零内联脚本/样式）               │
│   └─ 回环 Admin API（X-LocalMCP-Admin + 同源校验）                    │
│                                                                      │
│  [数据面] 127.0.0.1:8766（可独立启停、热切换与重启）                   │
│   ├─ Streamable HTTP MCP（JSON-RPC 2.0）+ 内置 14 工具或外部内核代理   │
│   ├─ 并行路由插槽 /r/<slot>/mcp（最多 16 个，超出拒绝）                │
│   └─ OAuth 2.0 授权服务器（DCR / PKCE / 后台审批 / Owner Token）      │
│                                                                      │
│  [本地状态目录] ~/.localmcp/                                          │
│   └─ config.json / admin-token.txt / owner-token.txt / oauth.json /  │
│      mcp-audit.jsonl / runtime.json / snapshots/ / tool-output/      │
└──────────────────────────────────────────────────────────────────────┘
```

## 权限模式与内置工具

| 工具 | 作用 | `readonly` | `write` | `full` |
|---|---|:--:|:--:|:--:|
| `workspace_info` | 返回工作区根目录、权限模式、可用工具清单与各项上限 | ✅ | ✅ | ✅ |
| `list_dir` | 列出目录树（深度 1–4，上限 300 条，跳过 `.git` 与 `node_modules`） | ✅ | ✅ | ✅ |
| `search_files` | 搜索 UTF-8 文本（正则或字面量、`include`/`exclude`、`filesOnly`、`contextLines`，worker 超时保护） | ✅ | ✅ | ✅ |
| `find_files` | 按路径 glob 或子串查找文件（`*.md` 匹配任意深度，worker 超时保护） | ✅ | ✅ | ✅ |
| `read_file` | 按行读取（最多 800 行或 64KB，超长行截断，返回 raw `sha256` 与截断原因） | ✅ | ✅ | ✅ |
| `read_many_files` | 单次批量读取最多 20 个文件（共享 128KB–192KB 预算） | ✅ | ✅ | ✅ |
| `read_media` | 读取工作区图片（`.png`/`.jpg`/`.webp`/`.gif`/`.svg`，上限 4MB）并返回多模态内容块 | ✅ | ✅ | ✅ |
| `get_file_info` | 返回文件类型、大小、mtime、权限、硬链接数、SHA-256 与 `validUtf8` | ✅ | ✅ | ✅ |
| `git_inspect` | 受控只读 Git 审查（`status`/`diff`/`log`/`show`，自动脱敏屏蔽敏感文件，无需 `full` 模式） | ✅ | ✅ | ✅ |
| `write_file` | 创建或覆写文件（原子写，支持 `expectedSha256`、`dryRun` 与写前快照） | ❌ | ✅ | ✅ |
| `edit_file` | 精确文本替换（支持单块或 `edits[]` 多块顺序替换、唯一匹配、`dryRun` 与逐行 EOL 保留） | ❌ | ✅ | ✅ |
| `apply_patch` | 多文件 `create`/`replace`（支持多块 `edits[]`）/`delete`/`move`（含二进制移动，上限 50 项，失败回滚） | ❌ | ✅ | ✅ |
| `run_command` | 在工作区执行 Shell 命令（每流头尾各 16KB + 完整输出落盘并返回 `outputId`，支持面板中止） | ❌ | ❌ | ✅ |
| `read_command_output` | 按 `outputId` 分段读取或正则检索 `run_command` 落盘的完整 stdout/stderr 日志 | ❌ | ❌ | ✅ |

- **严格隔离** 未授权工具不会出现在 `tools/list` 中，直接调用也会被拒绝，所有工具带真实 MCP `annotations`
- **不损坏文件** `edit_file` 与 `apply_patch` 使用严格 UTF-8 解码，非 UTF-8 或二进制文件直接拒绝且不改动原字节，保留 BOM 与未触碰行的换行符
- **防并发覆盖** 可将 `read_file` 或 `get_file_info` 返回的 raw-byte `sha256` 传入写入、编辑或补丁工具的 `expectedSha256`
- **不阻塞服务** `search_files` 与 `find_files` 在 `worker_threads` 中执行并带超时控制

## 安全保护与边界

| 保护层 | 默认行为 | 启动参数关闭 | 运行期热切换 |
|---|---|---|---|
| 工作区路径沙箱 | 文件工具严格限制在当前工作区内，拦截 `..`、绝对路径与符号链接逃逸 | `--no-sandbox` | `localmcp sandbox off\|on` 或管理后台开关 |
| 敏感路径过滤 | 拦截 `.git`、`.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker`、`.localmcp`、`.env*`（放行 `.example`/`.sample`/`.template`）、私钥/证书/密钥库、凭据文件及状态目录，Windows 额外拦截 ADS、保留设备名与尾随点/空格 | `--allow-sensitive`（含状态目录） | `localmcp sensitive off\|on` 或管理后台开关 |

两层保护相互独立。关闭状态仅在当前运行期有效，绝不持久化，重启管理后台后自动恢复默认开启，同时支持 `--ttl` 到期自动恢复。

需要特别注意以下边界。详见 [SECURITY.md](SECURITY.md)。

- **命令执行** `run_command` 仅在 `full` 模式下可用，拥有当前操作系统用户的权限。需要强隔离时请使用容器或受限账号
- **外部内核** 导入前请检查命令、参数、请求头和目标地址。内置工作区的路径保护不约束外部工具。外部只读护栏依赖上游声明的 `readOnlyHint`
- **凭据文件保护** `owner-token.txt`、`admin-token.txt` 与 `runtime.json` 以 `0600` 写入，`oauth.json` 当前为明文存储，依赖状态目录的系统权限保护，切勿共享或提交状态目录
- **端口隔离** 只转发数据面 MCP 端口，切勿把 Chrome CDP 调试端口、DSH 回环桥接端口（默认 `19876`）或 LocalMCP 管理后台端口（默认 `18765`）转发到公网
- **公网鉴权** 公网暴露时切勿使用 `--no-auth`

## CLI 命令速查

以下命令与 `src/cli.mjs` 帮助保持一致。

| 命令 | 说明 |
|---|---|
| `localmcp [面板选项]` / `localmcp panel [面板选项]` | 默认命令，仅启动本地 Web 管理面板（MCP 待机，可在面板内启动） |
| `localmcp start [启动选项]` / `localmcp --start` | 启动管理面板并立即启动 MCP 服务（`publishing.provider` 为 `auto` 时可能默认开启公网隧道） |
| `localmcp daemon <start\|stop\|status\|logs>` | 后台无窗口常驻运行（`start` 默认同时拉起 MCP，加 `--panel-only` 仅启动面板） |
| `localmcp mcp <start\|stop\|restart>` | 控制运行中后台里的 MCP 服务启停或重启 |
| `localmcp pause` / `resume` / `kill` | 暂停或恢复 MCP（不断托管隧道），或触发紧急熔断 |
| `localmcp status [--json]` | 查看运行中实例状态（面板、MCP、公网地址、工作区与模式） |
| `localmcp use [目录]` | 热切换运行中实例的工作区并保存到 `config.json` |
| `localmcp mode <readonly\|write\|full> [--ttl <分钟>]` | 热切换权限模式（附 `--ttl` 到期自动回退只读） |
| `localmcp sandbox <on\|off> [--ttl <分钟>]` | 临时开关路径沙箱（仅本次运行有效，重启后自动恢复） |
| `localmcp sensitive <on\|off> [--ttl <分钟>]` | 临时开关敏感路径过滤（仅本次运行有效，重启后自动恢复） |
| `localmcp reconnect` | 请求运行中实例立即重连托管隧道 |
| `localmcp import <mcp.json> [--config <文件>] [--overwrite] [--dry-run] [--json]` | 导入 Cursor / Claude / VS Code 的 `mcpServers` JSON 为并行插槽 |
| `localmcp autostart <on\|off\|status> [--panel-only] [--json]` | 配置当前用户开机自启（Windows 注册表 / macOS LaunchAgent / Linux systemd 用户服务） |
| `localmcp doctor [--json]` | 自检 Node、工作区、配置、状态目录、运行实例与隧道环境 |
| `localmcp help` / `localmcp version` | 显示帮助或版本号 |

常用参数包括 `--start`、`--panel-port <端口>`、`--config <文件>`、`--state-dir <目录>`、`--open`、`--save`、`-w`/`--workspace <目录>`、`--host <地址>`、`--port <端口>`、`--read-only`、`--allow-write`、`--allow-shell`、`--allow-sensitive`、`--no-sandbox`、`--no-auth`、`--no-tunnel`、`--tunnel <auto|external|tailscale|quick|named|ssh|none>`、`--ttl <分钟>`、`--panel-only`、`--public-url <url>`、`--tunnel-token <token>`、`--no-download`。

### 导入插槽和配置自启

- 支持 `--config <文件>` 指定目标配置文件、`--dry-run` 仅预览不写盘、`--overwrite` 覆盖同名插槽、`--json` 输出结构化摘要
- 最多支持 **16 个并行路由插槽**，合并或加载超出 16 个时会直接拒绝报错，不会静默截断已有路由
- 仅当运行实例与导入目标的配置路径一致时，后台才重新读取已保存的插槽。临时权限保留在内存中。`--json` 返回 `configPath`、`totalSlots` 和 `hotReloaded`，旧版后台不支持热更新时请在空闲后重启

`localmcp autostart on` 会注册执行 `daemon start` 的用户级自启项。默认随登录同时启动 MCP，传入 `--panel-only` 时仅自启本地管理面板。

## 可选 DSH 插件与并行插槽

除了内置本地工作区内核，LocalMCP 也可代理外部 MCP 服务，或搭配可选的 `dsh-plugin/` 让 Gemini 网页端调用 DSH 会话工具。

1. **安装插件并准备浏览器** 在 DSH 的 **插件 → 添加插件** 中选择 `dsh-plugin/` 目录，启动独立 Chrome、登录 Gemini 并刷新模型。插件内置的会话工具桥接 MCP 仅监听本机回环（默认 `http://127.0.0.1:19876/mcp`），只转发工具调用与结果，不负责聊天同步。同步与恢复细节见[同步 V2 说明](dsh-plugin/docs/SYNC-V2.md)。
2. **选择一种接入方式**
   - **主内核接入（`/mcp`）** 在 LocalMCP 管理后台的 **内核与工具 → 外部 HTTP MCP 内核** 中点击 **自动读取本机 DSH 桥接凭据**，测试连接后保存并启动或重启 MCP，公网入口为 `https://<公网域名>/mcp`
   - **并行路由插槽接入（例如 `/r/dsh/mcp`）** 保留默认的 `/mcp` 本地工作区主内核，在 **内核与工具 → 并行路由插槽** 中新增或导入 ID 为 `dsh` 的 HTTP 插槽指向本机桥接地址与 Token，公网入口为 `https://<公网域名>/r/dsh/mcp`，与主内核共用同一条公网入口和 RFC 9728 路径级 OAuth 发现
3. **审批与 Gemini 连接器** 在 **安全与防护** 中可选择 **委派上游内核审批**，避免与 DSH 原生审批重复。在 Gemini 连接器中添加对应公网 HTTPS 地址，名称填写 **`LocalMCP`** 并完成 OAuth 授权。
4. **网页 `@LocalMCP` 与会话路由** 从 DSH 发送消息时插件会重新挂载 `@LocalMCP`，无法选中连接器时不会提交。在 DSH 会话绑定后工具自动可用，24 小时内有活动的会话记为活跃（最多只读展示 5 个），超过 24 小时进入休眠并可用历史别名唤醒，超过 30 天无活动或执行解绑、删除会话时自动解除。存在多个活跃会话时，网页调用需通过 `dsh_session` 指定别名、短 ID 或完整会话 ID，省略会被拒绝并列出候选。
5. **严禁转发内部端口** 仅将 LocalMCP 数据面端口发布到公网，切勿转发 Chrome CDP 调试端口、DSH 会话工具桥接端口（默认 `19876`）或 LocalMCP 管理后台端口（默认 `18765`）。

如需挂载其他第三方 `stdio` 或 HTTP MCP（例如 Playwright、数据库或额外的本地目录），也可在管理后台粘贴 `mcpServers` / `servers` JSON 或使用 `localmcp import` 导入为并行插槽。

## 测试与验证

```bash
# 在源码目录运行自动化测试
npm test

# 语法、两个包的清单、链接、入口和全部自动化测试
npm run check
```

安装包只包含运行文件和文档。真实公网隧道测试需单独启动，详见[贡献指南](CONTRIBUTING.md)。

## 目录结构

```text
src/
  cli.mjs            # 命令行入口与子命令调度
  host.mjs           # 控制面与数据面分离宿主及穿透隔离自检
  config.mjs         # config.json 持久化、严格校验（含 MAX_SLOTS = 16）与 admin-token.txt
  app.mjs            # 兼容入口（导出 startLocalMcpHost 及旧版 startLocalMcp）
  server.mjs         # Streamable HTTP MCP 路由（含 2026-07-28 最小兼容）与鉴权
  tools.mjs          # 14 个工作区工具门面、双层防护、原子写、SHA-256 乐观锁与审批钩子
  tools/             # 工具定义（definitions）、公共规则（common）与审计日志（audit）
  kernel.mjs         # 可插拔外部 MCP 内核（Streamable HTTP/SSE 与 Stdio 客户端及治理）
  autostart.mjs      # 跨平台用户级开机自启管理（Windows / macOS / Linux）
  snapshots.mjs      # 写前自动文件快照与冲突检测回滚引擎
  oauth.mjs          # 零依赖 OAuth 2.0 授权服务器（DCR / PKCE / 后台审批 / Owner Token）
  tunnel.mjs         # cloudflared、Tailscale Funnel 与 localhost.run SSH 隧道管理
  supervisor.mjs     # 隧道监督器（存活探测、指数退避重试、手动重连）
  admin.mjs          # 控制面回环 Admin API 与严格 CSP 静态资源路由
  ui/                # 7 视图零依赖 Web 管理后台前端（含 mcp-json.js 插槽导入解析）
  runtime.mjs        # runtime.json 本地运行会话状态
  client.mjs         # CLI 使用的回环 Admin API 客户端
  search-worker.mjs  # search_files 与 find_files 的 worker_threads 入口
dsh-plugin/          # 可选 DSH 原生 Gemini Web 会话插件与会话工具桥接 MCP
test/                # 自动化测试套件与端到端冒烟测试
docs/                # 部署指南、架构决策文档与界面截图
```

## 致谢与许可证

- 最初派生自 [startGalway/gemini-bridge](https://github.com/startGalway/gemini-bridge)（MIT），完整变更说明见 [NOTICE](NOTICE)
- 设计调研参考了 [wsbridge-mcp](https://github.com/RolinShmily/wsbridge-mcp)、[gemini-local-agent-mcp](https://github.com/SumitaRinku/gemini-local-agent-mcp)、[Aura](https://github.com/XRSec/Aura) 与 [gemini-local-mcp](https://github.com/Isaac-ingrid/gemini-local-mcp)（仅借鉴设计思路，代码均独立实现）
- 本项目基于 [MIT License](LICENSE) 开源
