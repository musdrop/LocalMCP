# 安全策略与安全模型 (Security Policy)

## 支持的版本

| 版本 | 安全更新支持 |
|---|---|
| `0.2.x` | ✅ 支持 |
| `< 0.2.0` | ❌ 不再维护 |

## 安全模型与真实边界

LocalMCP 在设计上优先保障本地工作区与凭证安全，同时诚实公开能力边界：

1. **控制面与数据面隔离**
   - 本地 Web 管理后台强制绑定本机回环（默认 `127.0.0.1:18765`），经反代或隧道请求一律返回 `404`。
   - 管理后台启用严格 CSP（`script-src 'self'`、`style-src 'self'`），无 CORS 头，所有 `POST` 请求校验 `Origin` 与 `Sec-Fetch-Site`，且必须携带 `X-LocalMCP-Admin` 令牌。
2. **OAuth 2.0 与 Owner Token**
   - 内置标准 OAuth 2.0（RFC 9728 / 8414 / 7591 动态注册、Authorization Code、PKCE、refresh token 轮换）。
   - 无论本机还是公网访问，OAuth 同意页均**强制要求填写 Owner Token**；一次性 `nonce` 10 分钟过期且连续输错自动作废；拒绝跨源浏览器 `POST`。
   - 可在管理后台随时单独吊销客户端或一键全量吊销所有 OAuth 令牌。
3. **两层可独立关闭的防护**
   - **路径沙箱**：文件工具解析真实路径后严格限制在当前工作区内，拦截 `..`、绝对路径与符号链接逃逸。
   - **敏感路径过滤**：拦截 `.git`、`.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker`、`.localmcp`、`.env*`（放行 `.example/.sample/.template`）、私钥/证书文件及 LocalMCP 状态目录；Windows 上额外拒绝 NTFS ADS、保留设备名及尾随点/空格。
   - 关闭保护的状态**不会持久化**，重启即恢复默认开启。
4. **已知边界（请务必了解）**
   - **`run_command` 不是 OS 级沙箱**：仅在 `full` 模式下开放，以当前操作系统用户权限运行命令；内置危险命令黑名单仅为防误操作护栏，不能抵御恶意命令或绕过敏感过滤。需要强隔离请使用容器、WSL 或受限系统账号，或保持关闭 `full` 模式。
   - **凭据存储**：`owner-token.txt`、`admin-token.txt` 与 `runtime.json` 以 `0600` 权限写入；`oauth.json` 当前为明文存储，依赖状态目录的系统权限保护，请勿共享或提交状态目录。
   - **无逐次人工审批**：授权后由远程 AI 发起的工具调用会在本地直接执行，审计日志（`mcp-audit.jsonl`）用于事后追踪。

## 报告安全漏洞

如果你发现了安全漏洞（例如路径沙箱绕过、OAuth CSRF/授权绕过、管理后台越权访问等），**请勿在公开 Issue 中直接披露细节**。

请通过以下方式私下联系维护者：
- 使用 GitHub 仓库的 **Security → Report a vulnerability**（Private Vulnerability Reporting）功能；
- 或在提交报告时提供：受影响版本、复现步骤、潜在影响范围与（可选）修复建议。

我们会在确认后尽快评估并发布修复版本。
