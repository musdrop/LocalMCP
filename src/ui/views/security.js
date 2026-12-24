// Security & Protection view: path sandbox, sensitive filter, extra patterns,
// MCP authentication toggle, and read-only blocked command rules.

import { el, createSettingRow } from '../api.js';

export function renderSecurityView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;

  const sandboxRow = createSettingRow({
    id: 'secSandboxToggle',
    title: '工作区路径沙箱',
    desc: '限制文件读取、搜索与写入工具只能在当前工作区内操作（强烈建议开启）。',
    checked: st.sandboxEnabled,
    onChange: async () => {
      if (!sandboxRow.input.checked) {
        const ok = await ctx.confirm('确认关闭路径沙箱？', '关闭后文件工具将可访问工作区之外的任意本机路径。');
        if (!ok) { sandboxRow.input.checked = true; return; }
      }
      try {
        await ctx.api('POST', '/api/protection', { sandbox: sandboxRow.input.checked });
        ctx.toast(`路径沙箱已${sandboxRow.input.checked ? '开启' : '关闭'}`, sandboxRow.input.checked ? 'ok' : 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const sensitiveRow = createSettingRow({
    id: 'secSensitiveToggle',
    title: '敏感路径与凭证过滤',
    desc: '自动屏蔽 .env*、.git、.ssh、.aws、*.pem/*.key 与 LocalMCP 状态目录（强烈建议开启）。',
    checked: st.sensitiveFilter,
    onChange: async () => {
      if (!sensitiveRow.input.checked) {
        const ok = await ctx.confirm('高危操作：确认关闭敏感路径过滤？', '关闭后 .env、私钥以及状态目录中的 Owner Token / OAuth / Admin Token 均可被网页 AI 读取。');
        if (!ok) { sensitiveRow.input.checked = true; return; }
      }
      try {
        await ctx.api('POST', '/api/protection', { sensitiveFilter: sensitiveRow.input.checked });
        ctx.toast(`敏感路径过滤已${sensitiveRow.input.checked ? '开启' : '关闭'}`, sensitiveRow.input.checked ? 'ok' : 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const authRow = createSettingRow({
    id: 'secAuthToggle',
    title: 'MCP 访问认证（OAuth 2.0 + Owner Token）',
    desc: '公网暴露时务必开启；修改后需重启 MCP 生效。',
    checked: cfg.mcp.authEnabled !== false,
    onChange: async () => {
      if (!authRow.input.checked) {
        const ok = await ctx.confirm('高危操作：确认关闭 MCP 认证？', '关闭后任何访问你公网地址的人都无需授权即可调用工作区工具。');
        if (!ok) { authRow.input.checked = true; return; }
      }
      try {
        await ctx.api('POST', '/api/config', { mcp: { authEnabled: authRow.input.checked } });
        ctx.toast('认证设置已保存，请重启 MCP 生效', 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const coreCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '防护策略' }),
        el('p', { className: 'card-desc', text: '沙箱与敏感过滤热生效并持久化写入 config.json。' })
      )
    ),
    el('div', { className: 'setting-list' }, sandboxRow.row, sensitiveRow.row, authRow.row)
  );

  // Extra sensitive patterns
  const patternsArea = el('textarea', {
    id: 'cfgExtraSensitive',
    className: 'mono',
    placeholder: '每行一条，例如：\nsecrets/**\n*.secret\nconfig.local.json',
    value: (cfg.workspace.extraSensitivePatterns || []).join('\n'),
  });

  const extraCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '自定义敏感路径规则' }),
        el('p', { className: 'card-desc', text: '支持文件名或 glob 通配符（*、**、?），热生效。' })
      )
    ),
    el('div', { className: 'field' }, patternsArea),
    el('div', { className: 'card-foot' },
      el('span', { className: 'muted-sm', text: '仅在敏感路径过滤开启时生效。' }),
      el('button', {
        className: 'btn primary',
        type: 'button',
        text: '保存规则',
        onClick: async () => {
          const list = patternsArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          try {
            await ctx.api('POST', '/api/config', { workspace: { extraSensitivePatterns: list } });
            ctx.toast(`已保存 ${list.length} 条自定义规则`, 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      })
    )
  );

  // Built-in blocked commands
  const rules = st.blockedCommandRules || [];
  const rulesCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '内置高危命令拦截（只读）' }),
        el('p', { className: 'card-desc', text: '即使在完整模式下，以下破坏性命令仍会被自动阻断。' })
      )
    ),
    el('div', { className: 'check-list' },
      rules.map((r) => el('div', { className: 'check-item' },
        el('div', { className: 'check-main' },
          el('div', { className: 'check-name', text: r.reason }),
          el('div', { className: 'check-detail mono', text: r.pattern })
        ),
        el('span', { className: 'pill ok', text: '已拦截' })
      ))
    )
  );

  root.replaceChildren(coreCard, extraCard, rulesCard);
}
