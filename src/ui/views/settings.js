// System & Configuration view: diagnostics (doctor), audit settings, and config.json management.

import { el, downloadTextFile, createSettingRow } from '../api.js';

export function renderSettingsView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;

  // 1. Environment Diagnostics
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

  // 2. Audit logging preferences
  const auditRow = createSettingRow({
    id: 'cfgAuditEnabled',
    title: '启用工具调用审计日志',
    desc: '记录工具名、参数摘要、耗时与退出码到 mcp-audit.jsonl。',
    checked: cfg.logging.auditEnabled !== false,
  });
  const maxAuditInput = el('input', { id: 'cfgMaxAudit', type: 'number', min: 50, max: 50000, value: cfg.logging.maxAuditLines || 2000 });

  const logCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '审计日志设置' }),
        el('p', { className: 'card-desc', text: '热生效，立即写入 config.json。' })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'setting-list' }, auditRow.row),
      el('div', { className: 'field field-narrow' },
        el('label', { for: 'cfgMaxAudit', text: '最大保留条目数（50–50000）' }),
        maxAuditInput
      )
    ),
    el('div', { className: 'card-foot' },
      el('span', { className: 'muted-sm', text: '超出上限时自动裁剪最早的审计记录。' }),
      el('button', {
        className: 'btn primary',
        type: 'button',
        text: '保存日志设置',
        onClick: async () => {
          try {
            await ctx.api('POST', '/api/config', {
              logging: {
                auditEnabled: auditRow.input.checked,
                maxAuditLines: Number(maxAuditInput.value) || 2000,
              },
            });
            ctx.toast('审计日志设置已保存', 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      })
    )
  );

  // 3. Raw config.json editor
  const jsonEditor = el('textarea', {
    id: 'rawConfigEditor',
    className: 'mono editor-tall',
    value: JSON.stringify(cfg, null, 2),
  });
  const jsonErr = el('div', { className: 'field-error', hidden: true });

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
        ctx.toast('已载入配置，请核对后保存', 'ok');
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
    el('div', { className: 'card-foot' },
      el('span', { className: 'muted-sm', text: '导出时会自动脱敏移除第三方隧道 Token。' }),
      el('button', {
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
      })
    )
  );

  root.replaceChildren(diagCard, logCard, configCard);
  runDiag();
}
