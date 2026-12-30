# 公网发布与反向代理指南

**仅转发启用认证的 MCP 服务端口**（默认 `127.0.0.1:8766`）。本地管理后台（默认 `18765`）、DSH 会话工具桥接（默认 `19876`）和 Chrome 调试端口都应留在本机。使用前请核对主内核以及每个启用的插槽，详见[安全策略](../SECURITY.md)。

只想先配置时可运行 `node src/cli.mjs --open`。`start` 默认可能建立公网隧道。调试内置工作区可运行 `node src/cli.mjs start --host 127.0.0.1 --no-tunnel --read-only`。如另有独立反向代理，还需单独核对其转发规则。

## 发布模式一览

| `--tunnel` 模式 | 适用场景 | 固定域名 | 说明 |
|---|---|:--:|---|
| `auto`（默认） | 零配置快速体验 | ❌ | 优先尝试 Cloudflare Quick Tunnel，遇限流/失败且本机有 `ssh` 时自动回退 `localhost.run` |
| `tailscale` | 使用已登录的 Tailscale 设备 | ✅ | 通过 `tailscale funnel <port>` 提供与设备及 tailnet 名称关联的 `.ts.net` 地址 |
| `external`（推荐） | 自有服务器 + FRP / Nginx / Caddy / Tailscale Funnel | ✅ | LocalMCP 不托管 `frpc`，支持锁定 OAuth 公网 Origin |
| `quick` | 仅使用 Cloudflare Quick Tunnel | ❌ | 自动查找或下载 `cloudflared` |
| `named` | 自有 Cloudflare 域名 | ✅ | 配合 `--tunnel-token` 与 `--public-url` 使用 |
| `ssh` | 仅使用 `localhost.run` SSH 隧道 | ❌ | 执行 `ssh -R 80:127.0.0.1:<port> nokey@localhost.run` |
| `none` | 仅本机使用 / 手动调试 | — | 不建立任何公网隧道 |

---

## 方式一：自建 FRP / 反向代理（推荐）

适合已有公网服务器与域名的用户，域名固定、流量不经过第三方免费隧道。

### 1. 启动并保存配置

```bash
node src/cli.mjs start \
  --port 8766 \
  --tunnel external \
  --public-url https://mcp.example.com \
  --save
```

也可以在 Web 管理后台的 **「网络与公网发布」** 页面中直接选择 **外部自建 FRP / 反代** 并填写你的公网 HTTPS 地址。

### 2. 开启 OAuth 公网 Origin 锁定

在管理后台开启 **「OAuth 强制使用公网 Origin」** 后，即使前置 `frps` 或 Nginx 改写了 `Host` 头或未透传 `X-Forwarded-Proto`，OAuth 发现文档（`/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server`）仍会始终返回你的公网 HTTPS 地址，避免 AI 平台授权回调失败。

### 3. 配置参考

「网络与公网发布」页面可根据端口与域名生成以下三份配置。Caddy 和 Nginx 示例假定 `frps` 的 HTTP 虚拟主机端口为 `8080`，请按实际环境调整。反向代理应保留整个请求路径，确保 `/mcp`、`/r/<slot>/mcp`、`/.well-known/` 和 `/oauth/` 均可访问。

- `frpc.localmcp.toml` — 合并到你本机的 `frpc.toml`（仅转发 `127.0.0.1:8766`）
- `Caddyfile.localmcp` — 自动申请 HTTPS 证书并反向代理到 `frps` / 本地端口
- `nginx.localmcp.conf` 使用 HTTP/1.1 连接上游，关闭响应缓冲，设置 600 秒的上游读取超时。请替换证书、密钥路径和域名

配置完成后，在后台进行公网与管理面隔离自检，核对公网 `/health` 和管理面访问结果。自检只覆盖填写的公网入口，仍需单独检查主机防火墙和其他代理规则。

### 4. 连接 DSH 插件

用网关的外部 HTTP 内核配置本机 DSH 地址与 Bearer Token。若主内核已在使用，可新增 ID 为 `dsh` 的插槽。在 Gemini 连接器中填写 `https://mcp.example.com/mcp` 或 `https://mcp.example.com/r/dsh/mcp`，按实际路由选择。名称默认使用 `LocalMCP`。核对客户端和回调地址后，在本地管理后台批准授权，也可在同意页输入 Owner Token。详见[插件说明](../dsh-plugin/README.md)。

---

## 方式二：Cloudflare Tunnel（Quick / Named）

### Quick Tunnel（零配置，随机域名）

```bash
node src/cli.mjs start --workspace . --tunnel quick
```

- `cloudflared` 查找顺序：`LOCALMCP_CLOUDFLARED_BIN` 环境变量 → 状态目录 `bin/` → 系统 `PATH`；均不存在时自动下载（Node 下载失败会回退至 PowerShell / curl）。
- 随机隧道在重连后域名会变化，需要同步更新网页 AI 连接器里的地址。

### Named Tunnel（自有域名，固定地址）

通过当前进程环境提供 `LOCALMCP_TUNNEL_TOKEN`，避免在命令历史中保存令牌。检查已有配置，它会优先使用已保存的隧道令牌。公网地址也可通过 `LOCALMCP_PUBLIC_URL` 提供。

```bash
node src/cli.mjs start --workspace . --tunnel named --public-url https://mcp.example.com
```

---

## 方式三：localhost.run SSH 隧道

当 Cloudflare Quick Tunnel 触发 `429` 限流时，`auto` 模式会自动回退至 `localhost.run`；也可以显式指定：

```bash
node src/cli.mjs start --workspace . --tunnel ssh
```

## 使用 Tailscale Funnel

可以使用已有 Tailscale 设备的 HTTPS 地址。Funnel 对公网开放，需保留 LocalMCP 认证。可用性和限制取决于账号和网络策略。

1. 安装并登录 [Tailscale](https://tailscale.com)，在 Tailscale Admin Console 中启用 **MagicDNS** 与 **Funnel**。
2. 启动 LocalMCP 并选择 `tailscale` 模式（或在管理后台「网络与公网发布」中直接勾选 **Tailscale Funnel**）：

```bash
node src/cli.mjs start --workspace . --tunnel tailscale --save
```

LocalMCP 检测本机 `tailscale` CLI，托管 `tailscale funnel <port>` 并显示 `https://<主机>.<tailnet>.ts.net/mcp`。设备或网络改名后，请重新核对连接器地址。

## 隧道监督器与重连策略

- 内置隧道监督器每秒检查隧道进程存活状态；异常退出后立即重连。
- 启动失败按指数退避重试：`2s → 4s → 8s → 16s → 32s → 60s`。
- 可随时在管理后台点击重连，或执行 `localmcp reconnect` 跳过退避立即重建隧道。

## 信任边界说明

能终止 TLS 的服务商或反向代理有机会看到请求和响应，包括认证令牌与工具输出。固定域名本身不改变这个边界。请检查每一段链路的加密、访问日志和运维权限。敏感仓库优先使用完全受控的 HTTPS 入口，或关闭所有转发，仅在回环地址使用。
