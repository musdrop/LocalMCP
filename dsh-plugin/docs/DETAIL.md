# LocalMCP 会话桥接（DSH Session Bridge）

将任意一个运行中的 DSH 会话的工具环境暴露为本机回环地址的 Streamable HTTP MCP 服务（默认 `http://127.0.0.1:19876/mcp`，附带持久化 Bearer Token）。

## 工作方式

1. 本插件仅监听本机回环地址 `127.0.0.1`，不直接对外网暴露。
2. 在 **LocalMCP** 管理后台的「内核与工具」中，将 MCP 内核切换为 **外部 HTTP MCP 内核**，点击快捷预设填入 `http://127.0.0.1:19876/mcp` 并粘贴本插件生成的 Bearer Token。
3. LocalMCP 负责提供公网 HTTPS 穿透（Cloudflare / Tailscale / FRP / SSH）、OAuth 2.0 认证、审计与紧急熔断；网页端 Gemini / ChatGPT / Claude 发起的工具调用会实时落入当前绑定的 DSH 会话执行。
4. 在 DSH 的不同会话中，点击输入框上方状态条中的 **「绑定本会话」** 或输入 `/localmcp bind`，即可无需重新配置网页端连接器，热切换外部 AI 接管的 DSH 会话环境。

## 可用命令

- `/localmcp` 或 `/localmcp status`：查看本机 MCP 地址、绑定模式、当前会话与可用工具数
- `/localmcp bind`：将外部 MCP 锁定绑定到当前 DSH 会话
- `/localmcp auto`：切换为自动跟随最近活跃的 DSH 会话
- `/localmcp unbind`：暂停/解绑外部暴露（`tools/list` 返回空）
- `/localmcp token`：查看用于填入 LocalMCP 的 Bearer Token
- `/localmcp rotate`：立即轮换 Bearer Token

## 已知边界

- 外部工具调用在非模型对话轮次下执行，沿用目标 DSH 会话的工作目录、权限策略、终端、Timeline 与插件工具，不污染 DSH 原生聊天历史。
- 为避免重复弹窗，接入 LocalMCP 时建议在 LocalMCP「安全与防护」中选择 **「委派上游内核审批」**。
