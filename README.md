# LocalMCP

**简体中文** | [English](README.en.md)

[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![CI](https://github.com/musdrop/LocalMCP/actions/workflows/ci.yml/badge.svg)](https://github.com/musdrop/LocalMCP/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> **把你的本地电脑工作区变成一个公网 MCP 服务，直接交给网页版 AI（Gemini / ChatGPT / Claude）操作干活。**
> **零依赖的本地 MCP 公网化与安全治理网关（Zero-Dependency Local MCP Public Gateway & Governance Hub）。**
> 一行命令把任意本机 `stdio` / `Streamable HTTP` MCP 服务发布为带 **OAuth 2.1 鉴权、多槽位并行路由、权限护栏与审计日志** 的公网 HTTPS 端点，供网页端 / 移动端 / 云端 AI（Gemini、Claude、ChatGPT 等）安全调用；同时附带开箱即用的本地工作区内核与适用于 DeepSeek Harness（DSH）的 **DSH 原生 Gemini Web 会话** 插件。

![LocalMCP 本地管理后台](docs/panel.png)

## 为什么做 LocalMCP？

即便部分 AI 桌面端已陆续支持直接打开本地文件夹，**“桌面端原生本地目录”**与**“本地 MCP 公网化网关”**解决的依然是不同层级的问题：

| 能力维度 | AI 桌面端原生本地目录 | LocalMCP 网关 |
|---|---|---|
| **跨端 / 远程访问**（手机端、网页端、出差连家里电脑/内网服务器） | 仅限本机桌面 App | ✅ 任意网页端 / 移动端 / 云端 Agent 通过 HTTPS 接入 |
| **暴露任意本地 `stdio` / `HTTP` MCP**（SQLite、Playwright、私有工具、CUA 等） | 不负责公网化发布 | ✅ 支持粘贴 `mcpServers` JSON 一键批量导入并按 `/r/<slot>/mcp` 并行路由 |
| **统一认证与多客户端治理**（OAuth 2.1、按客户端限权、注解策略、审计回滚） | 绑定单一厂商客户端 | ✅ 一套网关同时服务 Gemini / Claude / ChatGPT，含只读护栏、人工审批与一键熔断 |
| **在 Gemini 网页端使用 DSH 会话工具** | 仅暴露静态文件 | ✅ 可发布附带插件的会话工具桥接 MCP，在一个连接器中按会话调用工具 |

**LocalMCP 的三层组合**：
1. **核心网关（MCP Public Gateway & Governance）**：把本机任意 `stdio` 或 `Streamable HTTP` MCP 统一加上公网穿透（Cloudflare / Tailscale Funnel / FRP）、OAuth 2.1（DCR + PKCE + RFC 9728 路径级发现）、多槽位路由（`/r/<slot>/mcp`）、客户端注解策略（`annotationMode` + `readOnlyHintTools` 白名单）、实时人工审批、审计日志与一键熔断；
2. **内置本地工作区内核（Bundled Workspace Kernel）**：面向手机端、网页端等无本地目录能力的远端 AI，开箱即用提供 14 个高复用文件/搜索/Git/命令工具（带路径沙箱、敏感过滤与写前快照回滚）；
3. **DSH 原生 Gemini Web 会话（Gemini Web Native For DSH，`dsh-plugin/`）**：在 DSH 中原生使用 Gemini Web 模型，通过 Chrome CDP 自动 1:1 绑定网页对话、双向同步上下文并原生上传图片。内置的会话工具桥接 MCP 可由 LocalMCP 网关发布到公网，供网页端调用 DSH 工具。

## 核心特性

- **开箱即用、零外部依赖**：纯 Node.js ≥ 20 原生实现，无任何 npm 依赖，Windows / macOS / Linux 行为一致。
- **任意本地 MCP 一键公网化 + 多槽位路由**：支持直接挂载外部 **Streamable HTTP / Stdio MCP**（支持 `${ENV_VAR}` / `${ENV_VAR:-default}` 运行时环境变量占位符、Stdio `stderr` 实时诊断与指数退避崩溃自动重启），支持网页端与 CLI（`localmcp import`）批量导入 `mcpServers` JSON 为并行路由插槽（`/r/<slot>/mcp` + RFC 9728 路径级 OAuth），并支持一键导出客户端配置 JSON。
- **统一网关安全治理**：提供协议级只读护栏（`readOnlyOnly`）、客户端注解策略（`upstream` / `relax_non_destructive` / `force_readonly_hint` + 主内核与分槽位 `readOnlyHintTools` 白名单）、分槽位工具清单检索与单工具开关、**本地面板实时人工审批**、按客户端最高权限上限（`maxMode`）、按槽位筛选的审计日志与一键熔断。
- **控制面 / 数据面物理分离**：本地 Web 管理后台固定监听本机回环（默认 `127.0.0.1:18765`），数据面 MCP 独立监听（默认 `127.0.0.1:8766`）；公网仅转发 MCP 端口，管理面板永不暴露公网，启停或重启 MCP 时后台不断线。
- **灵活的公网发布**：默认零配置自动隧道（Cloudflare Quick Tunnel + `localhost.run` SSH 回退），一等支持 **Tailscale Funnel（免费永久固定 `.ts.net` HTTPS 域名）** 与自有服务器 FRP / Caddy / Nginx 反向代理（内置配置生成器、OAuth 公网 Origin 锁定与一键穿透隔离自检）。
- **内置本地工作区内核（14 工具）**：面向手机/网页端等无本地目录能力的远端 AI，默认 `readonly` + 路径沙箱 + 敏感路径过滤；提供批量读取 `read_many_files`、多模态看图 `read_media`、只读 `git_inspect`、长日志续读 `read_command_output`、raw-byte SHA-256 乐观锁与**写前自动快照回滚**。
- **DSH 原生 Gemini Web 会话插件（`dsh-plugin/`）**：动态发现网页模型，支持在 DSH 和网页之间接续对话、原生上传图片与处理分叉。网关可一键读取插件的桥接凭据，按会话转发工具调用，DSH 原生工具卡片实时回显执行结果。
- **标准 MCP + OAuth 2.0**：内置完整 OAuth 2.0（动态客户端注册、PKCE、中英双语同意页、**本地管理后台一键批准免复制令牌**、按客户端独立最高权限上限与单独/全量吊销），兼容 MCP `2024-11-05` 及 `2026-07-28` 最小特性集。

## 文档导航

- [公网发布与反向代理指南](docs/DEPLOYMENT.md) — 自建 FRP (`frpc.toml`)、Caddy、Nginx、Cloudflare Tunnel 与 `localhost.run` 详细配置及信任边界
- [架构决策与路线图](docs/DECISION.md) — 同类项目对比、架构取舍、已落地能力与 Backlog
- [DSH 原生 Gemini Web 会话插件指南](dsh-plugin/README.md) — 在 DSH 安装插件、绑定网页对话及配置工具连接器
- [安全模型与漏洞报告](SECURITY.md) — 认证授权、沙箱边界、凭据存储与安全上报流程
- [更新日志](CHANGELOG.md) — 版本演进记录
- [贡献指南](CONTRIBUTING.md) — 本地开发、测试与 PR 规范

## 快速开始

前置条件：**Node.js ≥ 20**。

```bash
# 方式一：直接通过 npx 启动（发布至 npm 后可用）
npx localmcp --open

# 方式二：从源码运行
# 克隆仓库
git clone https://github.com/musdrop/LocalMCP.git
cd LocalMCP

# （可选）全局注册 localmcp 命令
npm link
```

启动服务：

```bash
# 1. 默认模式：仅启动本地 Web 管理后台（MCP 待机，可在页面内配置并一键启动）
node src/cli.mjs --open

# 2. 直接启动管理后台 + MCP 服务（等价于 node src/cli.mjs --start）
node src/cli.mjs start --workspace . --port 8766 --open

# 3. 搭配外部自建 FRP / 反向代理，并保存配置到 ~/.localmcp/config.json
node src/cli.mjs start --port 8766 --tunnel external --public-url https://mcp.example.com --save

# 4. 远程启停后台中的 MCP 服务（管理面板保持在线）
node src/cli.mjs mcp stop
node src/cli.mjs mcp start
```

启动后终端会打印本地管理后台链接、Owner Token 与公网 MCP 地址：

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

## 连接到网页 AI（各平台接入条件与入口）

1. 复制终端或管理后台里的 **公网 MCP 地址**（以 `/mcp` 结尾）。
2. 在支持标准「远程 MCP（Streamable HTTP + OAuth 2.0）」的网页 AI 中新建自定义连接器（下表整理了各主流平台的接入入口与订阅/账号限制，以各平台最新政策为准）：

   | 平台 | 订阅 / 账号限制 | 连接器入口 | 认证方式与备注 |
   |---|---|---|---|
   | **Gemini** (`gemini.google.com`) | 面向符合条件的**个人 Google 账号（18+）**（工作/学校账号暂不支持自助添加）；受地区、语言及 `Keep Activity` 开启状态影响，页面中能否看到 `+ Custom` 取决于账号资格 | `gemini.google.com/customize/connectors` → **+ Custom**（或 设置 → Connected Apps → 添加自定义应用） | 支持 HTTPS MCP + OAuth 2.0 动态客户端注册（LocalMCP 原生支持）；连好后在网页与移动端均可用 `@` 呼出 |
   | **ChatGPT** (`chatgpt.com`) | **需要付费订阅**：**Plus / Pro / Business / Enterprise / Edu**（**Free 免费版不支持**）；团队/企业版需管理员开启 | Settings → Connectors → Developer mode → Create custom connector | 支持远程 HTTPS MCP + OAuth 2.0 |
   | **Claude** (`claude.ai`) | **全档位支持**：**Free / Pro / Max / Ultra / Team / Enterprise**（**Free 免费版限 1 个**自定义连接器；Pro/Max 起无数量限制；Team/Enterprise 需 Owner 先添加） | Customize → Connectors → **+ Add** → Add custom connector | 支持 OAuth（自动检测/动态注册）、API Key（Bearer / 自定义 Header）或无认证；连好后同步至桌面端与移动端 |

3. 浏览器会跳转至 LocalMCP 的 **OAuth 同意页**（`<公网地址>/oauth/authorize`），确认客户端信息后粘贴终端里的 **Owner Token** 并点击 **Approve Access**。
4. 回到网页对话即可直接让 AI 操作本地项目，例如：「先看看当前仓库结构和 README，帮我修一下某个 bug 并跑一遍测试」。

> 不支持 OAuth 的客户端可使用静态令牌：`Authorization: Bearer <Owner Token>`，或秘密路径 `https://<域名>/s/<Owner Token>/mcp`（`?token=` 仅建议本机调试）。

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
│   ├─ Streamable HTTP MCP（JSON-RPC 2.0）+ 14 个工作区工具与审批/审计     │
│   └─ OAuth 2.0 授权服务器（DCR / PKCE / 一键批准 / 客户端限权 / 吊销）   │
│                                                                      │
│  [本地状态目录] ~/.localmcp/                                          │
│   └─ config.json / admin-token.txt / owner-token.txt / oauth.json /  │
│      mcp-audit.jsonl / runtime.json / snapshots/ / tool-output/      │
└──────────────────────────────────────────────────────────────────────┘
```

## 权限模式与工具集

| 工具 | 作用 | `readonly` | `write` | `full` |
|---|---|:--:|:--:|:--:|
| `workspace_info` | 返回工作区根目录、权限模式、可用工具清单与各项上限 | ✅ | ✅ | ✅ |
| `list_dir` | 列出目录树（深度 1–4，上限 300 条，自动跳过 `.git` / `node_modules`） | ✅ | ✅ | ✅ |
| `search_files` | 搜索 UTF-8 文本（正则/字面量、`include`/`exclude`、`filesOnly`、`contextLines` 上下文行，worker 超时保护） | ✅ | ✅ | ✅ |
| `find_files` | 按路径 glob 或子串查找文件（`*.md` 匹配任意深度，worker 超时保护） | ✅ | ✅ | ✅ |
| `read_file` | 按行读取（≤800 行 / 64KB，超长行截断；返回 raw-byte `sha256` 与截断原因） | ✅ | ✅ | ✅ |
| `read_many_files` | 单次批量读取最多 20 个文件（共享 128KB–192KB 预算），大幅减少网页端 AI 往返轮次 | ✅ | ✅ | ✅ |
| `read_media` | 读取工作区图片（`.png`/`.jpg`/`.webp`/`.gif`/`.svg`，≤4MB）并以多模态 image 块返回给网页 AI | ✅ | ✅ | ✅ |
| `get_file_info` | 返回文件类型、大小、mtime、权限、硬链接数、SHA-256 与 `validUtf8` 标志 | ✅ | ✅ | ✅ |
| `git_inspect` | 受控只读 Git 审查（`status`/`diff`/`log`/`show`，自动脱敏屏蔽敏感文件，无需开启 `full` 模式） | ✅ | ✅ | ✅ |
| `write_file` | 创建/覆写文件（原子写，支持 `expectedSha256` 乐观锁、`dryRun` 与写前快照） | ❌ | ✅ | ✅ |
| `edit_file` | 精确文本替换（支持单块或 `edits[]` 多块顺序替换、唯一匹配、`dryRun` 与逐行 EOL 保留） | ❌ | ✅ | ✅ |
| `apply_patch` | 多文件 `create`/`replace`（支持多块 `edits[]`）/`delete`/`move`（含二进制移动，≤50 项，失败自动回滚） | ❌ | ✅ | ✅ |
| `run_command` | 在工作区执行 Shell 命令（头尾各 16KB 输出 + 完整输出落盘并返回 `outputId`，支持面板随时中止） | ❌ | ❌ | ✅ |
| `read_command_output` | 按 `outputId` 分段读取或正则检索 `run_command` 落盘的完整 stdout/stderr 日志 | ❌ | ❌ | ✅ |

- **严格隔离**：未授权工具不会出现在 `tools/list` 中，直接调用也会被拒绝；所有工具均带诚实的 MCP `annotations`。
- **不损坏文件**：`edit_file` / `apply_patch` 采用严格 UTF-8 解码，非 UTF-8 / 二进制文件直接报错且不改动原字节；BOM 与未触碰行的换行符（CRLF / LF / 混合）原样保留。
- **防并发覆盖**：`read_file` / `get_file_info` 返回的 raw-byte `sha256` 可直接传入写入/编辑/补丁工具的 `expectedSha256`。
- **不阻塞服务**：`search_files` / `find_files` 在 `worker_threads` 中执行并带超时控制，病态正则或超大目录不会卡住 MCP 与管理后台。

## 两层安全保护

| 保护层 | 默认行为 | 启动参数关闭 | 运行期热切换 |
|---|---|---|---|
| **工作区路径沙箱** | 文件工具严格限制在当前工作区内，拦截 `..`、绝对路径及符号链接逃逸 | `--no-sandbox` | `localmcp sandbox off\|on`、管理后台开关 |
| **敏感路径过滤** | 拦截 `.git` `.ssh` `.gnupg` `.aws` `.kube` `.docker` `.localmcp`、`.env*`（放行 `.example/.sample/.template`）、私钥/证书/密钥库、凭据文件及状态目录；Windows 额外拦截 ADS、保留设备名与尾随点/空格 | `--allow-sensitive`（**含状态目录**） | `localmcp sensitive off\|on`、管理后台开关 |

两层保护相互独立；显式关闭属于高风险模式，终端与管理后台均会醒目提示，且关闭状态**不持久化**，重启后自动恢复默认开启。详见 [SECURITY.md](SECURITY.md)。

## CLI 命令速查

| 命令 | 说明 |
|---|---|
| `localmcp [选项]` / `localmcp panel` | 默认命令：仅启动本地 Web 管理后台（MCP 待机） |
| `localmcp start [选项]` / `localmcp --start` | 启动管理后台并立即拉起 MCP 服务 |
| `localmcp daemon <start\|stop\|status\|logs>` | 后台无窗口常驻运行管理后台与 MCP 服务 |
| `localmcp autostart <on\|off\|status> [--panel-only]` | 开启/关闭/查看跨平台用户级开机自启（Windows 注册表 / macOS LaunchAgent / Linux systemd） |
| `localmcp import <mcp.json> [--overwrite] [--dry-run]` | 从 Cursor / Claude Desktop / VS Code 的 `mcpServers` JSON 批量导入路由插槽 |
| `localmcp mcp <start\|stop\|restart>` | 远程启停或重启后台中的 MCP 服务 |
| `localmcp pause` / `resume` / `kill` | 暂停/恢复 MCP（不断开托管隧道），或触发紧急熔断（中止在途任务并降级只读） |
| `localmcp status [--json]` | 查看实例实时状态（面板端口、MCP 状态、工作区、模式、公网地址） |
| `localmcp use [目录]` | 热切换工作区并持久化至 `config.json`（支持 `~/xxx`） |
| `localmcp mode <readonly\|write\|full> [--ttl <分钟>]` | 热切换权限模式（附 `--ttl` 到期自动恢复只读） |
| `localmcp sandbox <on\|off>` / `localmcp sensitive <on\|off>` | 运行期临时开关两层安全保护（仅本次运行有效，重启管理后台后自动恢复开启，支持 `--ttl`） |
| `localmcp reconnect` | 立即重连内置托管隧道 |
| `localmcp doctor [--json]` | 环境与运行实例一键自检 |
| `localmcp help` / `localmcp version` | 查看帮助 / 版本号 |

常用参数：`--panel-port <端口>`（默认 `18765`）、`--port <端口>`（默认 `8766`）、`--host <地址>`、`-w/--workspace <目录>`、`--config <路径>`、`--save`、`--read-only` / `--allow-write` / `--allow-shell`、`--tunnel <auto\|external\|tailscale\|quick\|named\|ssh\|none>`、`--ttl <分钟>`、`--panel-only`、`--public-url <url>`、`--tunnel-token <token>`、`--state-dir <目录>`、`--no-sandbox`、`--allow-sensitive`、`--no-auth`、`--no-tunnel`、`--no-download`、`--open`。

## 进阶用法：接入外部 MCP 内核与 DSH 原生 Gemini Web 会话插件

除了默认开箱即用的内置本地工作区，LocalMCP 还可以作为**面向网页端 AI 的通用 MCP 安全网关**代理任意外部 MCP 服务：

1. **让 Gemini 网页端调用 DSH 会话工具**：
   - 在 DSH 的 **插件 → 添加插件** 中选择仓库里的 `dsh-plugin/` 目录。安装后可直接在 **插件 → DSH 原生 Gemini Web 会话 → 设置**（或 **设置 → 模型** 底部「Gemini Web」卡片）启动浏览器、登录 Gemini 并刷新模型，然后在任意对话中选择 Gemini Web 模型发消息；对话内点击右上角 **「DSH 原生 Gemini Web 会话」** 图标可一键展开会话面板进行同步或打开网页。此时无需公网网关。
   - 如需调用工具，在 LocalMCP 管理后台的 **内核与工具 → 外部 HTTP MCP 内核** 中点击 **自动读取本机 DSH 桥接凭据**，导入内置会话工具桥接 MCP 的地址（默认 `http://127.0.0.1:19876/mcp`）和 Token。测试连接后保存并启动或重启 MCP。
   - 在 **安全与防护** 中可选择 **委派上游内核审批**，避免与 DSH 原生审批重复。将网关的**公网 HTTPS 地址**添加到 Gemini 连接器，名称填写 **`LocalMCP`**，并完成授权。
   - 工具暴露自动跟随网页对话绑定：用 Gemini Web 模型发送第一条消息后自动可用，切换到其他模型也不会断开；超过 24 小时无活动自动休眠但可按历史别名唤醒，超过 30 天无活动自动解绑。在 DSH 面板的 **会话** 中可只读查看活跃会话（最多 5 个）、短 ID 和近期调用；多个活跃会话并存时，通过 `dsh_session` 指定别名、短 ID 或完整会话 ID，省略会被拒绝并列出候选会话。
2. **多槽位并行路由（`/r/<slot>/mcp`）与第三方 Stdio / HTTP MCP**：
   - 在 **「内核与工具 → 并行路由插槽」** 中，可保留默认 `/mcp` 主内核的同时，按需热挂载额外本地目录、`dsh --profile cua-mcp`、Playwright 或数据库 MCP，共用同一条公网隧道与 RFC 9728 路径级 OAuth 发现，修改即刻热生效。

## 测试与验证

```bash
# 运行全套离线自动化测试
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
  tools.mjs          # 14 个工作区工具门面、双层防护、原子写、SHA-256 乐观锁与审批钩子
  tools/             # 拆分后的工具定义（definitions）、公共规则（common）与审计/日志（audit）模块
  kernel.mjs         # 可插拔外部 MCP 内核（零依赖 Streamable HTTP/SSE & Stdio 客户端 + 协议级治理）
  autostart.mjs      # 跨平台用户级开机自启管理（Windows / macOS / Linux）
  snapshots.mjs      # 写前自动文件快照与冲突检测一键回滚引擎
  oauth.mjs          # 零依赖 OAuth 2.0 授权服务器（Origin 锁定、客户端管理与吊销）
  tunnel.mjs         # cloudflared 与 localhost.run SSH 隧道管理器
  supervisor.mjs     # 隧道监督器（存活探测、指数退避重试、手动重连）
  admin.mjs          # 控制面回环 Admin API 与严格 CSP 静态资源路由
  ui/                # 7 视图零依赖 Web 管理后台前端
  runtime.mjs        # runtime.json 本地运行会话管理
  client.mjs         # CLI 使用的回环 Admin API 客户端
  search-worker.mjs  # search_files / find_files 的 worker_threads 入口
dsh-plugin/          # DSH 原生 Gemini Web 会话：DSH 原生网页模型、双向同步与会话工具桥接 MCP
test/                # 自动化测试套件 + 端到端冒烟测试
docs/                # 部署指南、架构决策文档与界面截图
```

## 致谢与许可证

- 最初派生自 [startGalway/gemini-bridge](https://github.com/startGalway/gemini-bridge)（MIT），完整变更说明见 [NOTICE](NOTICE)。
- 设计调研参考了 [wsbridge-mcp](https://github.com/RolinShmily/wsbridge-mcp)、[gemini-local-agent-mcp](https://github.com/SumitaRinku/gemini-local-agent-mcp)、[Aura](https://github.com/XRSec/Aura)、[gemini-local-mcp](https://github.com/Isaac-ingrid/gemini-local-mcp)（仅借鉴设计思路，所有代码均独立实现）。
- 本项目基于 [MIT License](LICENSE) 开源。
