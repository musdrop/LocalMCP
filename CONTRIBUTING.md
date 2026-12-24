# 贡献指南 (Contributing to LocalMCP)

感谢你对 **LocalMCP** 的关注与贡献！在提交 Issue 或 Pull Request 之前，请先了解本项目的核心约束与开发流程。

## 核心设计原则

1. **零 npm 依赖**：保持 `package.json` 中 `dependencies` 为空，仅使用 Node.js ≥ 20 原生 API（如 `node:http`、`node:crypto`、`node:fs`、`node:worker_threads`、`node:test`）。
2. **三平台一致**：Windows / macOS / Linux 均需保持行为一致，路径处理、换行符与进程终止逻辑须兼顾 POSIX 与 Windows。
3. **默认安全与诚实边界**：任何新功能不得削弱默认 `readonly` + 路径沙箱 + 敏感过滤的安全基线；不要将黑名单包装成强沙箱。
4. **工具集克制**：优先提升现有工具的可靠性、可恢复性与模型成功率，而非盲目堆叠工具数量（详见 [docs/DECISION.md](docs/DECISION.md)）。

## 本地开发与测试

```bash
# 1. 确认 Node.js 版本 >= 20
node -v

# 2. 运行离线自动化测试套件
npm test

# 3. 本地启动管理后台调试
node src/cli.mjs --open

# 4. 可选：运行真实公网隧道端到端冒烟测试（需联网）
node test/manual-tunnel-smoke.mjs
```

## 代码规范

- 使用原生 ES Modules（`.mjs` / 前端 `.js`）。
- Web 管理后台（`src/ui/`）严格遵守 CSP（禁止内联 `<script>`、内联事件属性与内联 `style`），所有动态文本必须通过 DOM `textContent` / `value` 渲染，严禁拼接未转义的 `innerHTML`。
- 新增或修改核心行为时，请在 `test/` 下补充对应的 `node:test` 自动化用例，并确保 `npm test` 全部通过。

## 提交 Pull Request

1. Fork 本仓库并基于 `main` 创建功能分支（例如 `feat/oauth-token-hash` 或 `fix/windows-path-check`）。
2. 保持 commit 粒度清晰、说明具体改动意图。
3. 在 PR 描述中注明：改动背景、实现方式、测试结果（以及在哪个操作系统上验证）。
