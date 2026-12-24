// Logs & Audit Center view: cleanly aligned filter bar, MCP audit table, host log stream, and tunnel logs.

import { el, formatTime } from '../api.js';

export function renderLogsView(root, ctx) {
  let activeTab = 'audit';

  const tabAudit = el('button', { className: 'subtab active', type: 'button', text: 'MCP 工具审计' });
  const tabHost = el('button', { className: 'subtab', type: 'button', text: '服务运行日志' });
  const tabTunnel = el('button', { className: 'subtab', type: 'button', text: '内置隧道日志' });
  const bodyHost = el('div', { className: 'stack' });

  // Tab 1: Audit
  const toolFilter = el('select', null,
    el('option', { value: '', text: '全部工具' }),
    ...(ctx.status.allToolNames || []).map((name) => el('option', { value: name, text: name }))
  );
  const okFilter = el('select', null,
    el('option', { value: '', text: '全部结果' }),
    el('option', { value: 'true', text: '仅成功' }),
    el('option', { value: 'false', text: '仅失败' })
  );
  const qInput = el('input', { type: 'text', placeholder: '搜索参数、路径或错误码…' });
  const auditTableWrap = el('div', { className: 'table-wrap' });

  async function loadAudit() {
    const qs = new URLSearchParams({ limit: '100' });
    if (toolFilter.value) qs.set('tool', toolFilter.value);
    if (okFilter.value) qs.set('ok', okFilter.value);
    if (qInput.value.trim()) qs.set('q', qInput.value.trim());
    try {
      const data = await ctx.api('GET', `/api/audit?${qs.toString()}`);
      const entries = (data && data.entries) || [];
      if (!entries.length) {
        auditTableWrap.replaceChildren(el('div', { className: 'empty-state', text: '没有匹配的审计记录。' }));
        return;
      }
      auditTableWrap.replaceChildren(el('table', { className: 'data-table' },
        el('thead', null,
          el('tr', null,
            el('th', { text: '时间' }),
            el('th', { text: '工具' }),
            el('th', { text: '模式' }),
            el('th', { text: '参数摘要 / 错误' }),
            el('th', { text: '耗时' }),
            el('th', { className: 'col-right', text: '状态' })
          )
        ),
        el('tbody', null,
          entries.map((item) => el('tr', null,
            el('td', { className: 'mono cell-nowrap', text: formatTime(item.ts) }),
            el('td', { className: 'mono cell-nowrap', text: item.tool || '—' }),
            el('td', { className: 'cell-nowrap', text: item.mode || '—' }),
            el('td', null,
              el('div', { className: 'mono break-all', text: item.argsSummary || '—' }),
              item.errorMessage ? el('div', { className: 'field-error', text: `${item.errorCode || 'ERROR'}: ${item.errorMessage}` }) : null
            ),
            el('td', { className: 'cell-nowrap', text: `${item.durationMs ?? 0}ms` }),
            el('td', { className: 'col-right' },
              el('span', { className: item.ok ? 'pill ok' : 'pill danger', text: item.ok ? '成功' : '失败' })
            )
          ))
        )
      ));
    } catch (err) {
      auditTableWrap.replaceChildren(el('div', { className: 'empty-state', text: `加载失败：${err.message}` }));
    }
  }

  // Tab 2: Host logs
  const sourceFilter = el('select', null,
    ['', 'mcp', 'panel', 'config', 'publishing', 'tunnel', 'oauth', 'security', 'admin'].map((s) =>
      el('option', { value: s, text: s ? `来源：${s}` : '全部来源' })
    )
  );
  const hostLogsBox = el('pre', { className: 'code-box log-viewer' });

  async function loadHostLogs() {
    const qs = new URLSearchParams({ limit: '200' });
    if (sourceFilter.value) qs.set('source', sourceFilter.value);
    try {
      const data = await ctx.api('GET', `/api/logs?${qs.toString()}`);
      const entries = (data && data.entries) || [];
      hostLogsBox.textContent = entries.length
        ? entries.map((e) => `${formatTime(e.ts)} [${e.source || 'host'}/${e.level || 'info'}] ${e.message}`).join('\n')
        : '（暂无服务运行日志）';
    } catch (err) {
      hostLogsBox.textContent = `加载日志失败：${err.message}`;
    }
  }

  function renderActiveTab() {
    tabAudit.classList.toggle('active', activeTab === 'audit');
    tabHost.classList.toggle('active', activeTab === 'host');
    tabTunnel.classList.toggle('active', activeTab === 'tunnel');

    if (activeTab === 'audit') {
      bodyHost.replaceChildren(
        el('div', { className: 'filter-bar' },
          el('div', { className: 'field' }, toolFilter),
          el('div', { className: 'field' }, okFilter),
          el('div', { className: 'field' },
            el('div', { className: 'input-group' },
              qInput,
              el('button', { className: 'btn primary sm', type: 'button', text: '筛选', onClick: loadAudit })
            )
          )
        ),
        auditTableWrap
      );
      loadAudit();
    } else if (activeTab === 'host') {
      bodyHost.replaceChildren(
        el('div', { className: 'btn-row' },
          el('div', { className: 'field field-select-sm' }, sourceFilter),
          el('button', { className: 'btn sm', type: 'button', text: '刷新', onClick: loadHostLogs }),
          el('button', {
            className: 'btn danger-ghost sm',
            type: 'button',
            text: '清空缓冲',
            onClick: async () => {
              await ctx.api('POST', '/api/logs/clear', {});
              ctx.toast('已清空内存日志', 'ok');
              loadHostLogs();
            },
          })
        ),
        hostLogsBox
      );
      loadHostLogs();
    } else {
      const tunnel = ctx.status.tunnel || {};
      const lines = Array.isArray(tunnel.recentLogs) ? tunnel.recentLogs : [];
      bodyHost.replaceChildren(
        el('pre', {
          className: 'code-box log-viewer',
          text: lines.length
            ? lines.join('\n')
            : (tunnel.provider === 'external'
              ? '当前使用外部自建 FRP / 反代（LocalMCP 不托管 frpc），请在外部客户端查看日志。'
              : '暂无内置隧道日志输出。'),
        })
      );
    }
  }

  tabAudit.addEventListener('click', () => { activeTab = 'audit'; renderActiveTab(); });
  tabHost.addEventListener('click', () => { activeTab = 'host'; renderActiveTab(); });
  tabTunnel.addEventListener('click', () => { activeTab = 'tunnel'; renderActiveTab(); });
  toolFilter.addEventListener('change', loadAudit);
  okFilter.addEventListener('change', loadAudit);
  sourceFilter.addEventListener('change', loadHostLogs);
  qInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadAudit(); });

  const card = el('section', { className: 'card stack' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '日志与审计' }),
        el('p', { className: 'card-desc mono', text: ctx.status.auditFile || '—' })
      ),
      el('div', { className: 'card-head-actions' },
        el('div', { className: 'subtabs' }, tabAudit, tabHost, tabTunnel)
      )
    ),
    bodyHost
  );

  root.replaceChildren(card);
  renderActiveTab();
}
