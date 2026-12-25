# LocalMCP DSH Session Bridge (`localmcp-dsh-session-bridge`)

DeepSeek Harness (DSH) 插件包：将指定 DSH 会话的完整工具执行环境（文件读写、Shell、可见终端、Timeline、CUA 自动电脑操作、SSH 远程工作区以及已安装的社区插件工具）以标准 **Streamable HTTP MCP** 暴露在本机回环端口（默认 `http://127.0.0.1:19876/mcp`），供 **LocalMCP 网关** 安全发布给 Gemini / ChatGPT / Claude 网页端使用。

## 安装方式

在 DSH 桌面端或 Web 端中：
1. 打开 **插件（Plugins） → 添加插件（Add plugin）**；
2. 选择本目录（`<LocalMCP 仓库>/dsh-plugin`）安装即可（零第三方依赖，无需额外构建步骤）。

## 配合 LocalMCP 使用

1. 在 DSH 任意会话的输入框上方展开 **「LocalMCP 桥接」** 状态条（或在输入框运行 `/localmcp status` 与 `/localmcp token`），复制地址与 Bearer Token。
2. 打开 **LocalMCP 管理后台 → 内核与工具**：
   - 选择 **「外部 HTTP MCP 内核」**；
   - 点击快捷预设 **「填入 DSH 会话桥接插件（127.0.0.1:19876）」**；
   - 粘贴刚才复制的 Bearer Token，点击 **「测试连接并拉取工具」** 确认无误后点击 **「保存并重启 MCP」**。
3. 在 **LocalMCP → 安全与防护** 中保持 **「委派上游内核审批」**（避免与 DSH 原生审批弹窗重复）。
4. 后续在 DSH 切换项目或新开会话时，只需点击新会话中的 **「绑定本会话」**（或输入 `/localmcp bind`），即可无缝把网页端 Gemini 的工具执行环境热切换到新会话，无需修改 Gemini 网页端的连接器配置。

## 配置项（`cordis.patch.yml`）

- `port`：本机监听端口，默认 `19876`（仅绑定 `127.0.0.1`）。
- `autoBindLatest`：未手动锁定时是否自动跟随最近活跃的 DSH 会话，默认 `true`。
- `requireAuth`：是否强制校验 `Authorization: Bearer <token>`，默认 `true`。
- `excludedTools`：可选，需要隐藏不暴露给外部 MCP 的工具名数组（默认隐藏插件管理等高危元工具）。
