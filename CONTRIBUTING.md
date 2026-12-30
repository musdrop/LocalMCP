# 贡献指南

## 开发环境

从源码检出目录运行，需要 Node.js 20 或更高版本和 npm。主体与插件均无第三方 npm 运行依赖，无需安装依赖或构建前端。DSH 插件连接 Chrome 时需要宿主提供全局 `WebSocket`，例如 Node.js 22 或更高版本。

```sh
node --version
node src/cli.mjs --open
```

默认仅打开本地管理后台。如需运行 MCP，在关闭上一个实例后，可使用独立的测试工作区和状态目录。以下命令只启用回环监听，关闭托管隧道，并让内置主工作区保持只读。

```sh
node src/cli.mjs start --workspace . --host 127.0.0.1 --no-tunnel --read-only --state-dir .localmcp/dev
```

`start` 默认可能建立公网隧道。现有配置里的外部内核、并行插槽和独立反向代理需分别检查。请先阅读[安全策略](SECURITY.md)。

## 自动化检查

```sh
npm test
npm test -- --test-name-pattern="import keeps custom"
npm run check
```

- `npm test` 仅发现 `test/` 顶层的 `*.test.mjs`。测试使用 `node:test`，请使用隔离临时目录、回环随机端口和合成数据，关闭服务后清理测试资源。
- `npm run check` 先检查主体、插件、脚本与测试的语法，再以 `npm pack --dry-run` 核对两个包的入口、许可、文档链接、版本和文件清单，最后运行自动化测试。CI 覆盖 Windows、macOS 和 Linux 上的 Node.js 20、22、24。
- 仅在需要真实公网验证且有授权的环境中单独运行 `node test/manual-tunnel-smoke.mjs`。它会尝试建立公网隧道。不要直接运行整个 `test/` 目录。

## 改动位置与验收

| 范围 | 约定 |
| --- | --- |
| 网关与 CLI | 使用原生 ES Modules，兼顾三平台的路径、换行和进程生命周期。保留默认只读、路径沙箱和敏感过滤。变更配置时覆盖预览、持久化、重启和失败分支。 |
| 本地管理后台 | 前端在 `src/ui/`。新增资源需在 `src/admin.mjs` 的 `UI_ASSET_MAP` 中登记。遵守严格 CSP，用 DOM 事件和独立样式表，通过 `textContent` 或 `value` 显示动态文本。 |
| DSH 插件 | 在 DSH 的插件管理中选择 `dsh-plugin/` 目录。修改 RPC、语言或入口时同步检查客户端、宿主、清单及双语详情。涉及会话操作时请在空闲后重载，使用独立测试会话。参见[插件指南](dsh-plugin/README.md)和[同步 V2 验收清单](dsh-plugin/docs/SYNC-V2.md)。 |
| 本机 DSH 集成 | 指定 `DSH_INSTALL_DIR` 后，测试会加载已安装的 DSH 组件，以离线模型和临时会话检查历史导入、取消和重开。桌面版可通过 `DSH_NODE_EXECUTABLE` 指定宿主可执行文件。未配置安装目录时跳过该项。 |

## 提交与打包

1. 基于 `main` 创建分支，按修改目的拆分提交，附上相关测试和用户可见变更说明。
2. 提交前运行 `npm run check`。在 PR 中说明实际验证的平台、跳过的检查与剩余风险。请勿提交令牌、浏览器配置、会话记录、私有审计笔记或真实工作区样本。
3. 需要本地安装包时，在仓库根目录分别执行 `npm pack --ignore-scripts` 和 `npm pack ./dsh-plugin --ignore-scripts`。主体包内含完整插件，插件包可独立安装。两者各自从包清单读取版本。打包不会发布到 npm。
