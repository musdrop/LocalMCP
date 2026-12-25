# LocalMCP DSH Session Bridge (`localmcp-dsh-session-bridge`)

DeepSeek Harness (DSH) 插件包：通过**单一**本机回环 **Streamable HTTP MCP** 端点（默认 `http://127.0.0.1:19876/mcp`），将一个或多个 DSH 会话的真实工具执行环境（本地/SSH 远程工作区、终端、Timeline、CUA 自动电脑操作及已安装插件工具）共享给 **LocalMCP 网关**，供 Gemini / ChatGPT / Claude 网页端无需反复切换连接器即可并行操作。

## 安装方式

在 DSH 桌面端或 Web 端中：
1. 打开 **插件（Plugins） → 添加插件（Add plugin）**；
2. 选择本目录（`<LocalMCP 仓库>/dsh-plugin`）安装即可（零第三方依赖，无需额外构建步骤）。

## 配合 LocalMCP 使用

1. 在 DSH 任意会话的输入框上方点击 **「接入本会话」**（可同时接入多个会话到共享池，展开状态条可快速接入其他对话或调整默认会话）。
2. 打开 **LocalMCP 管理后台 → 内核与工具**：
   - 选择 **「外部 HTTP MCP 内核」**；
   - 点击 **「自动读取本机 DSH 桥接凭据」**（自动读取本机端口与 Bearer Token）；
   - 点击 **「测试连接并拉取工具」** 确认无误后点击 **「保存并重启 MCP」**。
3. 在 **LocalMCP → 安全与防护** 中保持 **「委派上游内核审批」**（避免与 DSH 原生审批弹窗重复）。
4. 外部 AI 仅需连接这**一个** MCP：
   - 调用 `session_info` 可查看全部已共享 DSH 会话的别名、短 ID（`#shortId`）、完整 `sessionId`、工作区目录与最近活跃时间；
   - 多会话并行时，在任意工具参数中附带 `dsh_session="<别名或短ID>"` 即可精准定向，省略则发往默认会话；面板中点击会话别名即可行内改名。

## 配置项（`cordis.patch.yml`）

- `port`：本机监听端口，默认 `19876`（仅绑定 `127.0.0.1`）。
- `requireAuth`：是否强制校验 `Authorization: Bearer <token>`，默认 `true`。
- `excludedTools`：可选，需要隐藏不暴露给外部 MCP 的工具名数组（默认隐藏插件管理等高危元工具）。
