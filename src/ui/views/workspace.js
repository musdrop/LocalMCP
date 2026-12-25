// Workspace & Tools view: workspace path switching, presets, permission mode,
// per-tool granular toggles, skipDirs and command timeout.

import { el, createToggle, createEffectBadge, bindDirtyForm } from '../api.js';

const MODE_CHOICES = [
  { id: 'readonly', title: '只读模式', desc: '仅列出目录、搜索、查找与读取文件，最安全。' },
  { id: 'write', title: '可写模式', desc: '开放 write_file、edit_file 与 apply_patch。' },
  { id: 'full', title: '完整模式（含 Shell）', desc: '额外开放 run_command，可执行本机命令。' },
];

export function renderWorkspaceView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;
  const ws = cfg.workspace;

  // 1. Workspace directory & presets
  const wsInput = el('input', { id: 'workspaceInput', type: 'text', className: 'mono', value: st.workspaceRoot || ws.root });
  const presetsWrap = el('div');

  const presets = ws.presets || [];
  if (!presets.length) {
    presetsWrap.replaceChildren(el('div', { className: 'muted-sm', text: '切换目录后会自动记录到常用工作区列表。' }));
  } else {
    presetsWrap.replaceChildren(
      el('div', { className: 'preset-list' },
        ...presets.map((p) => el('div', { className: 'preset-item' },
          el('span', { className: 'preset-path', title: p, text: p }),
          el('div', { className: 'btn-row' },
            el('button', {
              className: 'btn sm',
              type: 'button',
              disabled: p === st.workspaceRoot,
              text: p === st.workspaceRoot ? '当前' : '切换',
              onClick: async () => {
                try {
                  await ctx.api('POST', '/api/workspace', { workspace: p });
                  ctx.toast('已切换工作区', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            }),
            el('button', {
              className: 'btn danger-ghost sm',
              type: 'button',
              text: '移除',
              onClick: async () => {
                const next = presets.filter((item) => item !== p);
                try {
                  await ctx.api('POST', '/api/config', { workspace: { presets: next } });
                  ctx.toast('已移除收藏', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            })
          )
        ))
      )
    );
  }

  const wsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '工作区目录' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '切换目录后立即生效并保存到本地配置，无需重启 MCP。' })
      )
    ),
    el('div', { className: 'stack' },
      st.workspaceWarning
        ? el('div', { className: 'banner warn banner-inline' },
            el('div', { className: 'banner-body' },
              el('strong', { text: '目录范围提醒：' }),
              el('span', { text: st.workspaceWarning })
            ))
        : null,
      el('div', { className: 'field' },
        el('label', { for: 'workspaceInput', text: '绝对路径' }),
        el('div', { className: 'input-group' },
          wsInput,
          el('button', {
            className: 'btn',
            type: 'button',
            text: '浏览目录…',
            onClick: () => ctx.openFolderPicker({
              initialPath: wsInput.value.trim() || st.workspaceRoot,
              onSelect: async (chosen) => {
                wsInput.value = chosen;
                try {
                  await ctx.api('POST', '/api/workspace', { workspace: chosen });
                  ctx.toast('工作区已切换并立即生效', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            }),
          }),
          el('button', {
            className: 'btn primary',
            type: 'button',
            text: '切换工作区',
            onClick: async () => {
              const target = wsInput.value.trim();
              if (!target) { ctx.toast('请输入目录路径', 'warn'); return; }
              try {
                await ctx.api('POST', '/api/workspace', { workspace: target });
                ctx.toast('工作区已切换并立即生效', 'ok');
                await ctx.refresh();
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            },
          })
        )
      ),
      el('div', { className: 'field' },
        el('label', { text: '常用工作区' }),
        presetsWrap
      )
    )
  );

  // 2. Permission mode
  const modeCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '权限模式' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '点击卡片即刻切换并生效，无需重启服务。' })
      )
    ),
    el('div', { className: 'choice-grid-3' },
      MODE_CHOICES.map((m) => el('div', {
        className: `choice-card${st.mode === m.id ? ' selected' : ''}`,
        role: 'button',
        tabIndex: 0,
        onClick: async () => {
          if (st.mode === m.id) return;
          if (m.id === 'full') {
            const ok = await ctx.confirm('确认切换到完整模式？', '完整模式会开放 run_command，网页 AI 可以以你当前本机用户身份执行命令。');
            if (!ok) return;
          }
          try {
            await ctx.api('POST', '/api/mode', { mode: m.id });
            ctx.toast(`权限模式已切换为 ${m.id}`, 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      },
        el('div', { className: 'choice-card-title', text: m.title }),
        el('div', { className: 'choice-card-desc', text: m.desc })
      ))
    )
  );

  // 3. Per-tool toggles
  const disabledSet = new Set(ws.disabledTools || []);
  const catalog = st.toolCatalog || [];

  const toolTable = el('table', { className: 'data-table' },
    el('thead', null,
      el('tr', null,
        el('th', { text: '工具' }),
        el('th', { text: '最低模式' }),
        el('th', { text: '状态' }),
        el('th', { text: '功能说明' }),
        el('th', { className: 'col-right', text: '启用' })
      )
    ),
    el('tbody', null,
      catalog.map((t) => {
        const tgl = createToggle({
          checked: !disabledSet.has(t.name),
          onChange: async () => {
            if (tgl.input.checked) disabledSet.delete(t.name);
            else disabledSet.add(t.name);
            try {
              await ctx.api('POST', '/api/config', { workspace: { disabledTools: Array.from(disabledSet) } });
              ctx.toast(`工具 ${t.name} 已${tgl.input.checked ? '启用' : '禁用'}`, 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
              await ctx.refresh();
            }
          },
        });
        const statusPill = t.active
          ? el('span', { className: 'pill ok', text: '可用' })
          : (t.disabledByConfig
            ? el('span', { className: 'pill warn', text: '已禁用' })
            : el('span', { className: 'pill', text: `需 ${t.minMode}` }));
        return el('tr', null,
          el('td', { className: 'mono cell-nowrap', text: t.name }),
          el('td', { className: 'cell-nowrap', text: t.minMode }),
          el('td', { className: 'cell-nowrap' }, statusPill),
          el('td', { className: 'muted-sm', text: t.description }),
          el('td', { className: 'col-right' }, tgl.wrapper)
        );
      })
    )
  );

  const toolsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '单工具开关' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '按工具粒度精细启停，拨动开关即刻生效并保存。' })
      )
    ),
    el('div', { className: 'table-wrap' }, toolTable)
  );

  // 4. Scan & execution parameters
  const skipDirsInput = el('input', {
    id: 'cfgSkipDirs',
    type: 'text',
    className: 'mono',
    value: (ws.skipDirs || []).join(', '),
    placeholder: '.git, node_modules, dist',
  });
  const cmdTimeoutInput = el('input', {
    id: 'cfgCmdTimeout',
    type: 'number',
    min: 1000,
    max: 300000,
    value: ws.commandTimeoutMs || 30000,
  });

  const btnSaveParams = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存参数',
    onClick: async () => {
      const skipDirs = skipDirsInput.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      const commandTimeoutMs = Number(cmdTimeoutInput.value) || 30000;
      try {
        await ctx.api('POST', '/api/config', { workspace: { skipDirs, commandTimeoutMs } });
        ctx.toast('扫描与执行参数已保存并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const paramsHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [skipDirsInput, cmdTimeoutInput],
    getSnapshot: () => ({ skipDirs: skipDirsInput.value.trim(), timeout: Number(cmdTimeoutInput.value) }),
    buttons: [btnSaveParams],
    hintEl: paramsHint,
    cleanText: '超时范围 1000–300000 毫秒；保存后立即生效。',
    dirtyText: '参数已修改，点击保存后立即生效',
  });

  const paramsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '扫描与执行参数' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '控制遍历忽略目录及命令默认超时，保存后立即生效。' })
      )
    ),
    el('div', { className: 'grid-2' },
      el('div', { className: 'field' },
        el('label', { for: 'cfgSkipDirs', text: '忽略目录（逗号分隔）' }),
        skipDirsInput
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgCmdTimeout', text: 'run_command 默认超时（ms）' }),
        cmdTimeoutInput
      )
    ),
    el('div', { className: 'card-foot' },
      paramsHint,
      btnSaveParams
    )
  );

  root.replaceChildren(wsCard, modeCard, toolsCard, paramsCard);
}
