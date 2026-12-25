// System & Configuration view:
//   1. Console Preferences (instant toggles moved out of Network view)
//   2. Admin Panel Listening Port (requires restarting admin console)
//   3. Audit Logging Settings (instant toggle + inline cap save)
//   4. Environment Diagnostics (Doctor)
//   5. Raw config.json Import / Export / Editor (dirty-tracked save)

import { el, downloadTextFile, createSettingRow, createEffectBadge, bindDirtyForm } from '../api.js';

export function renderSettingsView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;

  // ---- Card 1: Console Preferences (Instant toggles) ----
  const persistRow = createSettingRow({
    id: 'cfgPersistAdminToken',
    title: '持久化 Admin Token',
    desc: '保存到状态目录 admin-token.txt，浏览器书签打开后台免重复验证。拨动立即保存。',
    checked: cfg.panel.persistAdminToken,
    onChange: async () => {
      try {
        await ctx.api('POST', '/api/config', { panel: { persistAdminToken: persistRow.input.checked } });
        ctx.toast(`Admin Token 持久化已${persistRow.input.checked ? '开启' : '关闭'}`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });
  const autoOpenRow = createSettingRow({
    id: 'cfgAutoOpen',
    title: 'CLI 启动时自动打开浏览器',
    desc: '等同于每次运行 CLI 默认附带 --open。拨动立即保存。',
    checked: cfg.panel.autoOpenBrowser,
    onChange: async () => {
      try {
        await ctx.api('POST', '/api/config', { panel: { autoOpenBrowser: autoOpenRow.input.checked } });
        ctx.toast(`启动自动打开浏览器已${autoOpenRow.input.checked ? '开启' : '关闭'}`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const consolePrefsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '管理后台偏好' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '本地控制台与命令行启动行为偏好，拨动开关立即保存。' })
      )
    ),
    el('div', { className: 'setting-list' }, persistRow.row, autoOpenRow.row)
  );

  // ---- Card 1.5: Admin Panel Port (Restart Management Console only) ----
  const panelPortInput = el('input', {
    id: 'cfgPanelPort',
    type: 'number',
    min: 0,
    max: 65535,
    value: cfg.panel.port,
  });
  const btnSavePanelPort = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存端口',
    onClick: async () => {
      try {
        await ctx.api('POST', '/api/config', { panel: { port: Number(panelPortInput.value) } });
        ctx.toast('管理后台端口已保存，请重启管理后台后生效', 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const panelPortHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [panelPortInput],
    getSnapshot: () => Number(panelPortInput.value),
    buttons: [btnSavePanelPort],
    hintEl: panelPortHint,
    cleanText: '固定监听本机 127.0.0.1（仅本机可访问），默认 18765，不可与 MCP 端口相同。',
    dirtyText: '端口已修改，保存后需重启管理后台生效',
  });

  const panelPortCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '管理后台监听端口' }),
          createEffectBadge('restart-panel')
        ),
        el('p', { className: 'card-desc', text: '更改后需重启管理后台才会使用新端口，不影响 MCP 服务配置。' })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'inline-save-row' },
        el('div', { className: 'field' },
          el('label', { for: 'cfgPanelPort', text: '监听端口（固定绑定本机 127.0.0.1）' }),
          panelPortInput
        ),
        btnSavePanelPort
      ),
      panelPortHint
    )
  );

  // ---- Card 2: Audit Logging Preferences (Instant toggle + inline cap save) ----
  const auditRow = createSettingRow({
    id: 'cfgAuditEnabled',
    title: '启用工具调用审计日志',
    desc: '记录工具名、调用方、参数摘要、Diff 与耗时到 mcp-audit.jsonl。拨动立即生效。',
    checked: cfg.logging.auditEnabled !== false,
    onChange: async () => {
      try {
        await ctx.api('POST', '/api/config', { logging: { auditEnabled: auditRow.input.checked } });
        ctx.toast(`工具调用审计日志已${auditRow.input.checked ? '开启' : '关闭'}`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });
  const maxAuditInput = el('input', { id: 'cfgMaxAudit', type: 'number', min: 50, max: 50000, value: cfg.logging.maxAuditLines || 2000 });
  const btnSaveAuditCap = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存上限',
    onClick: async () => {
      try {
        await ctx.api('POST', '/api/config', { logging: { maxAuditLines: Number(maxAuditInput.value) || 2000 } });
        ctx.toast('审计保留上限已保存并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const auditCapHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [maxAuditInput],
    getSnapshot: () => Number(maxAuditInput.value),
    buttons: [btnSaveAuditCap],
    hintEl: auditCapHint,
    cleanText: '超出上限时自动裁剪最早的审计记录。',
    dirtyText: '保留上限已修改，点击保存即可立即生效',
  });

  const logCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '审计日志设置' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '开关拨动即刻生效，无需重启服务。' })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'setting-list' }, auditRow.row),
      el('div', { className: 'inline-save-row' },
        el('div', { className: 'field' },
          el('label', { for: 'cfgMaxAudit', text: '最大保留条目数（50–50000）' }),
          maxAuditInput
        ),
        btnSaveAuditCap
      ),
      auditCapHint
    )
  );

  // ---- Card 3: Environment Diagnostics ----
  const diagContainer = el('div', null, el('div', { className: 'empty-state', text: '运行自检中…' }));

  async function runDiag() {
    try {
      const data = await ctx.api('GET', '/api/diagnostics');
      const checks = (data && data.checks) || [];
      diagContainer.replaceChildren(
        el('div', { className: 'check-list' },
          ...checks.map((c) => el('div', { className: 'check-item' },
            el('div', { className: 'check-main' },
              el('div', { className: 'check-name mono', text: c.name }),
              el('div', { className: 'check-detail', text: c.detail })
            ),
            el('span', {
              className: c.status === 'PASS' ? 'pill ok' : (c.status === 'WARN' ? 'pill warn' : (c.status === 'INFO' ? 'pill info' : 'pill danger')),
              text: c.status,
            })
          ))
        )
      );
    } catch (err) {
      diagContainer.replaceChildren(el('div', { className: 'empty-state', text: `自检失败：${err.message}` }));
    }
  }

  const diagCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '环境自检（Doctor）' }),
        el('p', { className: 'card-desc mono', text: `状态目录 ${st.stateDir}` })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', { className: 'btn sm', type: 'button', text: '重新自检', onClick: runDiag })
      )
    ),
    diagContainer
  );

  // ---- Card 4: Raw config.json editor ----
  const jsonEditor = el('textarea', {
    id: 'rawConfigEditor',
    className: 'mono editor-tall',
    value: JSON.stringify(cfg, null, 2),
  });
  const jsonErr = el('div', { className: 'field-error', hidden: true });
  const btnSaveRaw = el('button', {
    id: 'btnSaveRawConfig',
    className: 'btn primary',
    type: 'button',
    text: '校验并保存 JSON',
    onClick: async () => {
      let parsed;
      try {
        parsed = JSON.parse(jsonEditor.value);
        jsonErr.hidden = true;
      } catch (err) {
        jsonErr.textContent = `JSON 语法错误：${err.message}`;
        jsonErr.hidden = false;
        return;
      }
      try {
        await ctx.api('POST', '/api/config/import', { config: parsed });
        ctx.toast('配置已保存', 'ok');
        await ctx.refresh();
      } catch (err) {
        jsonErr.textContent = err.message;
        jsonErr.hidden = false;
        ctx.toast(err.message, 'err');
      }
    },
  });
  const rawHint = el('span', { className: 'muted-sm' });
  const rawDirty = bindDirtyForm({
    controls: [jsonEditor],
    getSnapshot: () => jsonEditor.value,
    buttons: [btnSaveRaw],
    hintEl: rawHint,
    cleanText: '导出时会自动脱敏移除第三方隧道 Token。',
    dirtyText: 'JSON 已修改，点击右侧校验并保存',
  });

  const fileInput = el('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    onChange: async () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      try {
        const text = await f.text();
        JSON.parse(text);
        jsonEditor.value = text;
        jsonErr.hidden = true;
        rawDirty.sync();
        ctx.toast('已载入配置，请核对后点击保存', 'ok');
      } catch (err) {
        ctx.toast(`文件不是合法 JSON：${err.message}`, 'err');
      } finally {
        fileInput.value = '';
      }
    },
  });

  const configCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '本地配置文件（config.json）' }),
        el('p', { className: 'card-desc mono', text: st.configPath || '—' })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', {
          className: 'btn sm',
          type: 'button',
          text: '导出',
          onClick: async () => {
            try {
              const data = await ctx.api('GET', '/api/config/export');
              downloadTextFile('localmcp.config.json', JSON.stringify(data.config, null, 2) + '\n', 'application/json;charset=utf-8');
              ctx.toast('已导出脱敏配置', 'ok');
            } catch (err) {
              ctx.toast(err.message, 'err');
            }
          },
        }),
        el('button', { className: 'btn sm', type: 'button', text: '导入', onClick: () => fileInput.click() }),
        el('button', {
          className: 'btn danger-ghost sm',
          type: 'button',
          text: '恢复默认',
          onClick: async () => {
            const ok = await ctx.confirm('确认恢复默认配置？', '端口、公网模式、权限与安全规则将重置为默认值（保留当前工作区路径与令牌文件）。');
            if (!ok) return;
            try {
              await ctx.api('POST', '/api/config/reset', {});
              ctx.toast('已恢复默认配置', 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
            }
          },
        })
      )
    ),
    fileInput,
    el('div', { className: 'field' }, jsonEditor, jsonErr),
    el('div', { className: 'card-foot' }, rawHint, btnSaveRaw)
  );

  root.replaceChildren(consolePrefsCard, panelPortCard, logCard, diagCard, configCard);
  runDiag();
}
