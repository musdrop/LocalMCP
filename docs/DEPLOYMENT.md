# 公网发布与反向代理指南

LocalMCP 将**控制面**（本地 Web 管理后台，默认 `127.0.0.1:18765`）与**数据面**（MCP 服务，默认 `127.0.0.1:8766`）物理分离。无论采用哪种公网发布方式，都**只应转发数据面 MCP 端口**，切勿将管理后台端口暴露到公网。

## 发布模式一览

| `--tunnel` 模式 | 适用场景 | 固定域名 | 说明 |
|---|---|:--:|---|
| `auto`（默认） | 零配置快速体验 | ❌ | 优先尝试 Cloudflare Quick Tunnel，遇限流/失败且本机有 `ssh` 时自动回退 `localhost.run` |
| `tailscale`（零成本固定） | 个人免费固定 HTTPS 域名 | ✅ | 调用本机 `tailscale funnel <port>`，无需自有服务器与购买域名即可获得永久 `.ts.net` 地址 |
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

Web 管理后台的「网络与公网发布」页面内置了 **实时配置生成器**，可根据你当前的端口与域名一键导出：

- `frpc.localmcp.toml` — 合并到你本机的 `frpc.toml`（仅转发 `127.0.0.1:8766`）
- `Caddyfile.localmcp` — 自动申请 HTTPS 证书并反向代理到 `frps` / 本地端口
- `nginx.localmcp.conf` — Nginx HTTPS 反向代理配置（含 Streamable HTTP 长连接与关闭缓冲建议）

配置完成后，可在同一页面点击 **「一键公网穿透与管理面隔离自检」**，自动验证：
1. 公网 `/health` 是否正确路由到当前 LocalMCP 实例；
2. 管理后台端口是否保持仅回环隔离、未误暴露到公网。

---

## 方式二：Cloudflare Tunnel（Quick / Named）

### Quick Tunnel（零配置，随机域名）

```bash
node src/cli.mjs start --workspace . --tunnel quick
```

- `cloudflared` 查找顺序：`LOCALMCP_CLOUDFLARED_BIN` 环境变量 → 状态目录 `bin/` → 系统 `PATH`；均不存在时自动下载（Node 下载失败会回退至 PowerShell / curl）。
- 随机隧道在重连后域名会变化，需要同步更新网页 AI 连接器里的地址。

### Named Tunnel（自有域名，固定地址）

```bash
node src/cli.mjs start \
  --workspace . \
  --tunnel named \
  --tunnel-token <你的 Cloudflare Tunnel Token> \
  --public-url https://mcp.example.com \
  --save
```

也可以通过环境变量 `LOCALMCP_TUNNEL_TOKEN` 和 `LOCALMCP_PUBLIC_URL` 传入。

---

## 方式三：localhost.run SSH 隧道

当 Cloudflare Quick Tunnel 触发 `429` 限流时，`auto` 模式会自动回退至 `localhost.run`；也可以显式指定：

```bash
node src/cli.mjs start --workspace . --tunnel ssh
```

## 方式四：Tailscale Funnel（零成本永久固定域名）

如果你没有公网云服务器，也不想每次重连随机隧道都去网页 AI 后台重新配置连接器 URL，推荐直接使用个人免费的 **Tailscale Funnel**：

1. 安装并登录 [Tailscale](https://tailscale.com)，在 Tailscale Admin Console 中启用 **MagicDNS** 与 **Funnel**。
2. 启动 LocalMCP 并选择 `tailscale` 模式（或在管理后台「网络与公网发布」中直接勾选 **Tailscale Funnel**）：

```bash
node src/cli.mjs start --workspace . --tunnel tailscale --save
```

LocalMCP 会自动检测本机 `tailscale` CLI，托管 `tailscale funnel <port>` 并读取你永久不变的 `https://<主机>.<tailnet>.ts.net/mcp` 地址。

## 隧道监督器与重连策略

- 内置隧道监督器每秒检查隧道进程存活状态；异常退出后立即重连。
- 启动失败按指数退避重试：`2s → 4s → 8s → 16s → 32s → 60s`。
- 可随时在管理后台点击重连，或执行 `localmcp reconnect` 跳过退避立即重建隧道。

## 信任边界说明

使用第三方免费隧道（Cloudflare Quick Tunnel / `localhost.run`）时，TLS 在隧道服务商侧终止，意味着服务商理论上可以看到经过隧道的明文流量（包含读取的文件内容与认证令牌）。处理敏感仓库时，建议使用 **自有服务器 FRP + HTTPS**、**Cloudflare Named Tunnel**，或 `--tunnel none` 仅在本机使用。
