# LocalMCP 路线决策与 backlog

> 决策（2026-12-24）：**保留 LocalMCP 的 Node 零依赖核心并持续迭代，不换基座；把同类项目的最佳设计融合进现有实现。**
> 详细行为与用法见 [README](../README.md)。

## 1. 评估过的同类项目

| 项目 | 形态 | 抓取时状态 | 结论 |
|---|---|---|---|
| [RolinShmily/wsbridge-mcp](https://github.com/RolinShmily/wsbridge-mcp) | Go 单二进制，OAuth 2.1 + `os.Root` 沙箱，托管 cloudflared / Tailscale | v0.1.3，0 star，161 测试 | 工程质量最高，但刻意无任意 shell、无 Quick/SSH 回退、无 Web 面板；`bbolt` 独占锁使运行期 CLI 无法读/吊销授权 |
| [SumitaRinku/gemini-local-agent-mcp](https://github.com/SumitaRinku/gemini-local-agent-mcp) | Node + Express + MCP SDK，14 工具，三模式 | 1 star，96 个传递依赖 | 文档亮眼但安全与文档不符（伪 CIMD、XFF 限流可绕过、无同源校验、审批模式服务端不强制、shell 过滤薄弱）；只借鉴工具设计 |
| [XRSec/Aura](https://github.com/XRSec/Aura) | Tauri 2 + Rust 桌面桥，文件/Shell/技能/Pi | 3 star，缺 LICENSE | 默认 `power` + `~/` + `unrestricted`，远程可自改安全配置，伪造只读注解；无隧道自动重连；只借鉴 UI/诊断思路 |
| [Isaac-ingrid/gemini-local-mcp](https://github.com/Isaac-ingrid/gemini-local-mcp) | Python + Win32 ctypes，35 工具 | 0.3.0，0 star | 安全与事务设计最强（句柄级防护、SHA-256 补丁、回收站、只读 Git），但 Windows-only，无面板/热切换/自动重连 |

## 2. 为什么继续在 LocalMCP 上迭代

1. **产品定位最完整**：零依赖 + 本地 Web 面板 + 模式/工作区/保护热切换 + 自动快速隧道与 SSH 回退 + 自动重连监督器；没有一家同时具备且工程可靠。
2. **换基座会丢掉已有资产**：多视图管理后台、CLI、74 项自动化测试与零依赖跨平台能力；Go/Rust/Python+Win32 生态与现有迭代方式不兼容。
3. **融合方式**：不拼装多语言代码，只移植**设计模式**（敏感路径过滤、Windows 路径消毒、写入基线与原子写、唯一匹配编辑、批量补丁回滚、CLI `doctor`、OAuth 吊销、默认安全姿态），保持单一代码路径。

## 3. 已融合 / 已落地（v0.1.0 → v0.2.1）

- **两层可关闭的保护**：工作区路径沙箱 + 敏感路径过滤（含状态目录、Windows ADS/保留名），启动参数、CLI 与面板均可开关。
- **工具层正确性**：严格 UTF-8 编辑、raw-byte SHA-256 闭环、逐行 EOL 保留的共享编辑引擎、`apply_patch`（`dryRun`/回滚/载荷上限/权限保留）、搜索与查找的 worker 超时、`read_file` 截断原因、命令头尾输出与落盘、POSIX 进程组终止。
- **协议**：工具 `annotations`、MCP `2026-07-28` 最小兼容（`server/discover`、`resultType`、缓存提示），旧客户端响应不变。
- **架构与运维**：控制面（回环 Web 管理后台）与数据面（可独立启停 MCP Runtime）物理分离、`~/.localmcp/config.json` 配置持久化与持久化 Admin Token、7 视图零依赖管理后台（含 `frpc.toml`/Caddy/Nginx 参考配置生成与穿透隔离自检）、一等支持外部自建 FRP/反代及 OAuth 公网 Origin 锁定、完整 CLI 子命令、`runtime.json` 本地会话、OAuth 客户端管理与全量吊销、隧道监督器。

## 4. 明确不做（避免无边界膨胀）

- 不做原生桌面壳：先用跨平台 Web 面板 + `--open`；若产品化，采用 **Tauri 2 轻壳 + Node Sidecar**，不复刻全量重写。
- 不做通用后台任务管理器、常驻进程、交互式 PTY。
- 不做跨平台回收站/删除工具、撤销/历史快照（`apply_patch` 的 delete 仅为显式可审计的文件删除）。
- 不做多根目录 `@alias`；不做 OS 级沙箱或 Win32 绑定（保持零依赖跨平台）。
- 不为了「功能多」加工具：验收标准是模型成功率与不误改文件，不是工具数量。

## 5. Backlog

| 优先级 | 项目 | 说明 |
|---|---|---|
| P0 | OAuth 加固二阶段 | token 哈希落盘、refresh 轮换宽限窗口、`iss`、`application_type`、redirect host 约束、按来源限流（避免全局锁） |
| P0 | 协议补齐与互操作 | `Mcp-Method`/`Mcp-Name` 头校验、`subscriptions/listen` + `tools/list_changed` 推送；用官方 TS/Python SDK 实测旧版与 2026-07-28 客户端 |
| P1 | 工具结果双通道 | 纯文本 + `structuredContent`/`outputSchema`，先量化 token 再迁移；统一错误结构（`code`/`hint`/`retryable`） |
| P1 | 敏感根目录与凭据清单 | 默认拒绝把敏感目录作为工作区根；扩充 `.config/gcloud`、`.cargo/credentials.toml`、`.vault-token`、`.terraform*`、`credentials.json` 等；支持自定义模式 |
| P1 | 写前快照与撤销 | 有上限/TTL 的版本快照，面板或 CLI 一键恢复 |
| P1 | Kill Switch | 面板紧急阻断 `/mcp` 并终止在途命令；工具级审批必须服务端强制（MRTR 或本地面板） |
| P1 | 搜索细节 | 非法正则 fallback 标记或严格模式、`include`/`exclude` 大小写语义、`contextLines`、cursor 分页、worker 池 |
| P2 | 异步与慢盘预算 | `get_file_info` 哈希可选/异步、`read_file` 大文件流式、写/补丁异步、单次调用时间预算 |
| P2 | 原子写边界 | 硬链接 / xattr / ACL 语义文档与测试；硬链接数 >1 时警告或原地覆写选项 |
| P2 | 受控后台任务 | 任务数上限、TTL 淘汰、关闭时 stopAll、输出续读 |
| P2 | 审计增强 | 增加 `resultBytes`/`truncated`/`cacheHit` 字段与周报聚合（错误码 Top N、超时、截断比例、每工具 p95） |
| P3 | 真实模型评测与跨平台 CI | 任务成功率 ≥85%、越权写入 = 0、平均工具调用数 −15%、单任务 token −20%、错误可恢复 ≥90%、搜索/大目录场景 `/health` p95 < 100ms；Linux/macOS 跑 POSIX 进程组与符号链接用例 |
| P3 | 可选能力 | 媒体读取、批量读文件、只读 Git 工具（按需评估，保持零依赖） |

## 6. 决策原则

1. 零 npm 依赖、Node ≥ 20、三平台一致优先；新增依赖需压倒性理由。
2. 默认只读 + 两层保护开启；写/命令能力显式开启、可即时收回。
3. 诚实的安全声明：黑名单/allowlist 是护栏不是沙箱，文档写清真实边界。
4. 工具集收敛：只加高复用、主流 Agent 必需的原语。
5. 单一核心 + 可选外壳：CLI、面板、未来桌面壳都围绕同一 Node 核心与 admin API。

## 7. 资料说明

早期的竞品代码级分析报告与工具层评审报告属于一次性决策输入，结论已凝练到本文件与 README，原文不再随仓库维护（需要时可从上述公开仓库与各项目 README 重新获取）。
