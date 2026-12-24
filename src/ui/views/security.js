// Security & Protection view: session-only path sandbox & sensitive filter with optional TTL,
// Human-in-the-Loop approval mode, pre-write snapshots, extra sensitive patterns, and blocked commands.

import { el, createSettingRow, formatRemaining } from '../api.js';

const APPROVAL_CHOICES = [
  { id: 'off', title: '直通执行（关闭审批）', desc: '授权后直接执行工具，依靠审计日志与写前快照兜底。' },
  { id: 'shell', title: '仅 Shell 命令需审批', desc: '仅当 AI 调用 run_command 时在本地面板弹窗确认。' },
  { id: 'mutations', title: '所有写入与命令需审批', desc: '每次改文件/打补丁/跑命令前均展示完整 Diff 供确认。' },
];

export function renderSecurityView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;
  const ws = cfg.workspace || {};

  const ttlSelect = el('select', { id: 'secDisableTtl', className: 'client-mode-select' },
    el('option', { value: '0', text: '仅本次会话（重启恢复）' }),
    el('option', { value: '15', text: '15 分钟后自动恢复' }),
    el('option', { value: '30', text: '30 分钟后自动恢复' }),
    el('option', { value: '60', text: '60 分钟后自动恢复' })
  );

  const sandboxRow = createSettingRow({
    id: 'secSandboxToggle',
    title: '工作区路径沙箱',
    desc: '限制文件读取、搜索与写入工具只能在当前工作区内操作。关闭仅本次会话有效，不会持久化。',
    checked: st.sandboxEnabled,
    onChange: async () => {
      let ttlMinutes;
      if (!sandboxRow.input.checked) {
        const ok = await ctx.confirm('确认临时关闭路径沙箱？', '关闭后文件工具将可访问工作区之外的任意本机路径（不落盘，重启自动恢复开启）。');
        if (!ok) { sandboxRow.input.checked = true; return; }
        ttlMinutes = Number(ttlSelect.value) || undefined;
      }
      try {
        await ctx.api('POST', '/api/protection', { sandbox: sandboxRow.input.checked, ...(ttlMinutes ? { ttlMinutes } : {}) });
        ctx.toast(`路径沙箱已${sandboxRow.input.checked ? '开启' : '临时关闭（不落盘）'}`, sandboxRow.input.checked ? 'ok' : 'warn');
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
    desc: '自动屏蔽 .env*、.git、.ssh、.aws、*.pem/*.key 与 LocalMCP 状态目录。关闭仅本次会话有效，不会持久化。',
    checked: st.sensitiveFilter,
    onChange: async () => {
      let ttlMinutes;
      if (!sensitiveRow.input.checked) {
        const ok = await ctx.confirm('高危操作：确认临时关闭敏感路径过滤？', '关闭后 .env、私钥以及状态目录中的令牌均可被网页 AI 读取（不落盘，重启自动恢复开启）。');
        if (!ok) { sensitiveRow.input.checked = true; return; }
        ttlMinutes = Number(ttlSelect.value) || undefined;
      }
      try {
        await ctx.api('POST', '/api/protection', { sensitiveFilter: sensitiveRow.input.checked, ...(ttlMinutes ? { ttlMinutes } : {}) });
        ctx.toast(`敏感路径过滤已${sensitiveRow.input.checked ? '开启' : '临时关闭（不落盘）'}`, sensitiveRow.input.checked ? 'ok' : 'warn');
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
        el('p', {
          className: 'card-desc',
          text: st.elevationExpiresAt && st.elevationExpiresAt > Date.now()
            ? `高危关闭状态仅本次会话有效（不写入 config.json）· 剩余 ${formatRemaining(st.elevationExpiresAt)} 自动恢复。`
            : '高危关闭状态仅本次会话有效，绝不持久化到 config.json，重启后自动恢复默认开启。',
        })
      ),
      el('div', { className: 'card-head-actions' }, ttlSelect)
    ),
    el('div', { className: 'setting-list' }, sandboxRow.row, sensitiveRow.row, authRow.row)
  );

  // Human-in-the-Loop Approval card
  let selectedApproval = ws.requireApproval || 'off';
  const approvalTimeoutInput = el('input', {
    id: 'cfgApprovalTimeout',
    type: 'number',
    min: 15,
    max: 300,
    value: ws.approvalTimeoutSec || 60,
  });
  const approvalCards = new Map();
  const syncApprovalUI = () => {
    for (const [id, node] of approvalCards.entries()) {
      node.classList.toggle('selected', id === selectedApproval);
    }
  };

  const approvalCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '本地面板实时人工审批（Human-in-the-Loop）' }),
        el('p', { className: 'card-desc', text: '开启后，网页 AI 发起指定高危操作前会挂起请求，在管理后台实时弹出 Diff/命令审批卡片；拒绝时可附修改意见返回给 AI。' })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'choice-grid-3' },
        APPROVAL_CHOICES.map((c) => {
          const card = el('div', {
            className: `choice-card${selectedApproval === c.id ? ' selected' : ''}`,
            role: 'button',
            tabIndex: 0,
            onClick: () => { selectedApproval = c.id; syncApprovalUI(); },
            onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectedApproval = c.id; syncApprovalUI(); } },
          },
            el('div', { className: 'choice-card-title', text: c.title }),
            el('div', { className: 'choice-card-desc', text: c.desc })
          );
          approvalCards.set(c.id, card);
          return card;
        })
      ),
      el('div', { className: 'field field-narrow' },
        el('label', { for: 'cfgApprovalTimeout', text: '单次审批等待超时（秒，15–300）' }),
        approvalTimeoutInput
      )
    ),
    el('div', { className: 'card-foot' },
      el('span', { className: 'muted-sm', text: '超时无人响应将自动拒绝执行；热生效并保存。' }),
      el('button', {
        className: 'btn primary',
        type: 'button',
        text: '保存审批策略',
        onClick: async () => {
          try {
            await ctx.api('POST', '/api/config', {
              workspace: {
                requireApproval: selectedApproval,
                approvalTimeoutSec: Number(approvalTimeoutInput.value) || 60,
              },
            });
            ctx.toast('人工审批策略已保存并生效', 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      })
    )
  );

  // Pre-write snapshots card
  const snapshotsRow = createSettingRow({
    id: 'cfgSnapshotsEnabled',
    title: '写前自动快照（支持一键回滚）',
    desc: '每次 write_file / edit_file / apply_patch 落盘前自动备份原始文件字节到状态目录 snapshots/（单文件 ≤10MB，总上限 100MB）。',
    checked: ws.snapshotsEnabled !== false,
  });
  const maxSnapshotsInput = el('input', {
    id: 'cfgMaxSnapshots',
    type: 'number',
    min: 10,
    max: 1000,
    value: ws.maxSnapshots || 100,
  });

  const snapshotCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '写前快照与一键回滚' }),
        el('p', { className: 'card-desc', text: 'AI 误改未提交代码时，可在「日志与审计 → 写前快照回滚」一键恢复。' })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', { className: 'btn sm', type: 'button', text: '管理快照', onClick: () => ctx.navigate('logs') })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'setting-list' }, snapshotsRow.row),
      el('div', { className: 'field field-narrow' },
        el('label', { for: 'cfgMaxSnapshots', text: '最大保留快照份数（10–1000）' }),
        maxSnapshotsInput
      )
    ),
    el('div', { className: 'card-foot' },
      el('span', { className: 'muted-sm', text: '超出上限时自动清理最早的快照；热生效。' }),
      el('button', {
        className: 'btn primary',
        type: 'button',
        text: '保存快照设置',
        onClick: async () => {
          try {
            await ctx.api('POST', '/api/config', {
              workspace: {
                snapshotsEnabled: snapshotsRow.input.checked,
                maxSnapshots: Number(maxSnapshotsInput.value) || 100,
              },
            });
            ctx.toast('快照设置已保存', 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      })
    )
  );

  // Extra sensitive patterns
  const patternsArea = el('textarea', {
    id: 'cfgExtraSensitive',
    className: 'mono',
    placeholder: '每行一条，例如：\nsecrets/**\n*.secret\nconfig.local.json',
    value: (ws.extraSensitivePatterns || []).join('\n'),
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

  root.replaceChildren(coreCard, approvalCard, snapshotCard, extraCard, rulesCard);
}
