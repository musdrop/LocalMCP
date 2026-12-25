# LocalMCP 会话桥接（DSH Session Bridge）

通过**单一**本机回环 Streamable HTTP MCP 端点（默认 `http://127.0.0.1:19876/mcp`，附带持久化 Bearer Token），将一个或多个运行中的 DSH 会话共享给 LocalMCP 网关与外部网页 AI，无需每个会话重复配置连接器。

## 工作方式

1. 本插件仅监听本机回环地址 `127.0.0.1`，不直接对外网暴露。
2. 在 **LocalMCP** 管理后台的「内核与工具」中，将 MCP 内核切换为 **外部 HTTP MCP 内核**（或在「并行路由插槽」中挂载），点击 **「自动读取本机 DSH 桥接凭据」** 即可一键自动填入地址与 Bearer Token。
3. 在任意 DSH 会话输入框上方的 **LocalMCP** 状态条点击 **「接入本会话」**（或展开面板一键接入其他运行中的会话），即可把多个会话加入同一个共享池；点 **「设为默认」** 可指定缺省目标会话。
4. 外部 AI 仅需连接**一个** MCP：
   - 内置只读工具 `session_info` 可随时查询所有已共享会话的别名、短 ID（`#shortId`）、完整 `sessionId`、标题、工作区目录与最近活跃时间（点击面板中的别名即可行内改名，支持中英文）；
   - 每个代理工具自动附带可选 `dsh_session` 参数（省略走默认会话，填写别名、短 ID 或会话 ID 即可跨会话并行操作，互不串台）；
   - 首次调用或切换会话/目录时，工具结果顶部自动附带极简会话上下文提示。

## 可用命令

- `/localmcp` 或 `/localmcp status`：查看本机 MCP 地址、已接入共享的会话清单与工具数
- `/localmcp bind [别名]`：将当前 DSH 会话接入共享池并设为默认
- `/localmcp add [别名]`：将当前 DSH 会话加入共享池（保留现有默认会话）
- `/localmcp default`：将当前 DSH 会话设为默认目标会话
- `/localmcp unbind`：将当前会话移出共享池
- `/localmcp clear`：清空所有已共享会话并暂停对外暴露
- `/localmcp token`：查看用于填入 LocalMCP 的 Bearer Token
- `/localmcp rotate`：立即轮换 Bearer Token

## 已知边界

- 外部工具调用在非模型对话轮次下执行，沿用目标 DSH 会话的工作目录、权限策略、终端、Timeline 与插件工具，不污染 DSH 原生聊天历史。
- 为避免重复弹窗，接入 LocalMCP 时建议在 LocalMCP「安全与防护」中选择 **「委派上游内核审批」**。
