// Logs & Audit Center view: filterable MCP audit table with expandable color-coded Diff & command output,
// pre-write snapshots & one-click rollback tab, host log stream, and tunnel logs.

import { el, formatTime, renderDiffBlock } from '../api.js';

let activeLogsAuditListener = null;

export function renderLogsView(root, ctx) {
  if (activeLogsAuditListener) {
    window.removeEventListener('localmcp:audit', activeLogsAuditListener);
    activeLogsAuditListener = null;
  }

  const VALID_TABS = new Set(['audit', 'snapshots', 'host', 'tunnel']);
  const reqTab = ctx.routeParams && ctx.routeParams.tab;
  let activeTab = VALID_TABS.has(reqTab) ? reqTab : 'audit';
  const switchTab = (nextTab) => {
    if (!VALID_TABS.has(nextTab)) return;
    activeTab = nextTab;
    try {
      const nextHash = nextTab === 'audit' ? '#/logs' : `#/logs?tab=${nextTab}`;
      if (location.hash !== nextHash) history.replaceState(null, '', `${location.pathname}${nextHash}`);
    } catch (_) { /* ignore */ }
    renderActiveTab();
  };

  const tabAudit = el('button', { className: 'subtab active', type: 'button', text: 'MCP 工具审计' });
  const tabSnapshots = el('button', { className: 'subtab', type: 'button', text: '写前快照回滚' });
  const tabHost = el('button', { className: 'subtab', type: 'button', text: '服务运行日志' });
  const tabTunnel = el('button', { className: 'subtab', type: 'button', text: '内置隧道日志' });
  const bodyHost = el('div', { className: 'stack' });

  // Tab 1: Audit
  const configuredSlots = Array.isArray(ctx.status.slots) ? ctx.status.slots : [];
  const slotFilter = el('select', null,
    el('option', { value: '', text: '全部槽位' }),
    el('option', { value: 'main', text: '主内核 (main)' }),
    ...configuredSlots.map((s) => el('option', { value: s.id, text: `槽位：${s.label || s.id} (${s.id})` }))
  );
  const toolFilter = el('select', null,
    el('option', { value: '', text: '全部工具' }),
    ...(ctx.status.allToolNames || []).map((name) => el('option', { value: name, text: name }))
  );
  const okFilter = el('select', null,
    el('option', { value: '', text: '全部结果' }),
    el('option', { value: 'true', text: '仅成功' }),
    el('option', { value: 'false', text: '仅失败' })
  );
  const qInput = el('input', { type: 'text', placeholder: '搜索参数、路径、调用方或错误码…' });
  const auditTableWrap = el('div', { className: 'table-wrap' });
  let auditEntries = [];
  const expandedAuditIds = new Set();

  function renderAuditTable() {
    if (!auditEntries.length) {
      auditTableWrap.replaceChildren(el('div', { className: 'empty-state', text: '没有匹配的审计记录。' }));
      return;
    }
    const rows = [];
    for (const item of auditEntries) {
      const hasDetail = Boolean(item.diffPreview || item.outputId || item.snapshotId || item.errorMessage);
      const isOpen = expandedAuditIds.has(item.id);
      rows.push(el('tr', {
        className: hasDetail ? 'audit-row-clickable' : '',
        onClick: hasDetail ? () => {
          if (expandedAuditIds.has(item.id)) expandedAuditIds.delete(item.id);
          else expandedAuditIds.add(item.id);
          renderAuditTable();
        } : null,
      },
        el('td', { className: 'mono cell-nowrap', text: formatTime(item.ts) }),
        el('td', { className: 'mono cell-nowrap' },
          el('span', { text: item.tool || '—' }),
          item.slotId && item.slotId !== 'main'
            ? el('span', { className: 'pill', style: 'margin-left:6px', text: item.slotId })
            : null
        ),
        el('td', { className: 'cell-nowrap muted-sm', text: item.clientName || (item.authType === 'owner' ? 'Owner' : '—') }),
        el('td', { className: 'cell-nowrap', text: item.mode || '—' }),
        el('td', null,
          el('div', { className: 'mono break-all', text: item.argsSummary || '—' }),
          item.errorMessage ? el('div', { className: 'field-error', text: `${item.errorCode || 'ERROR'}: ${item.errorMessage}` }) : null,
          hasDetail ? el('div', { className: 'muted-sm', text: isOpen ? '点击收起详情' : `点击查看${item.diffPreview ? ' Diff' : ''}${item.outputId ? ' 命令输出' : ''}${item.snapshotId ? ' / 回滚' : ''}` }) : null
        ),
        el('td', { className: 'cell-nowrap', text: `${item.durationMs ?? 0}ms` }),
        el('td', { className: 'col-right cell-nowrap' },
          el('span', { className: item.ok ? 'pill ok' : 'pill danger', text: item.ok ? '成功' : '失败' })
        )
      ));

      if (isOpen) {
        const outputContainer = el('div');
        const loadStream = async (streamName) => {
          outputContainer.replaceChildren(el('div', { className: 'muted-sm', text: `正在读取 ${streamName}…` }));
          try {
            const out = await ctx.api('GET', `/api/audit/output?id=${encodeURIComponent(item.outputId)}&stream=${streamName}`);
            outputContainer.replaceChildren(el('pre', { className: 'code-box log-viewer', text: out.content || `（${streamName} 为空）` }));
          } catch (err) {
            outputContainer.replaceChildren(el('div', { className: 'field-error', text: err.message }));
          }
        };
        rows.push(el('tr', { className: 'audit-detail-row' },
          el('td', { colspan: '7' },
            el('div', { className: 'audit-detail-box' },
              el('div', { className: 'audit-detail-head' },
                el('span', { className: 'muted-sm mono', text: `ID: ${item.id} · 工作区: ${item.workspace || '—'}${item.exitCode !== null && item.exitCode !== undefined ? ` · exit=${item.exitCode}` : ''}` }),
                el('div', { className: 'btn-row' },
                  item.outputId ? [
                    el('button', { className: 'btn sm', type: 'button', text: '查看 stdout', onClick: (e) => { e.stopPropagation(); loadStream('stdout'); } }),
                    el('button', { className: 'btn sm', type: 'button', text: '查看 stderr', onClick: (e) => { e.stopPropagation(); loadStream('stderr'); } }),
                  ] : null,
                  item.snapshotId
                    ? el('button', {
                        className: 'btn danger-ghost sm',
                        type: 'button',
                        text: '回滚此次修改',
                        onClick: (e) => {
                          e.stopPropagation();
                          ctx.restoreSnapshot(item.snapshotId);
                        },
                      })
                    : null
                )
              ),
              item.diffPreview ? renderDiffBlock(item.diffPreview) : null,
              outputContainer
            )
          )
        ));
      }
    }

    auditTableWrap.replaceChildren(el('table', { className: 'data-table' },
      el('thead', null,
        el('tr', null,
          el('th', { text: '时间' }),
          el('th', { text: '工具' }),
          el('th', { text: '调用方' }),
          el('th', { text: '模式' }),
          el('th', { text: '参数摘要 / 错误' }),
          el('th', { text: '耗时' }),
          el('th', { className: 'col-right', text: '状态' })
        )
      ),
      el('tbody', null, ...rows)
    ));
  }

  async function loadAudit() {
    const qs = new URLSearchParams({ limit: '100' });
    if (slotFilter.value) qs.set('slot', slotFilter.value);
    if (toolFilter.value) qs.set('tool', toolFilter.value);
    if (okFilter.value) qs.set('ok', okFilter.value);
    if (qInput.value.trim()) qs.set('q', qInput.value.trim());
    try {
      const data = await ctx.api('GET', `/api/audit?${qs.toString()}`);
      auditEntries = (data && data.entries) || [];
      renderAuditTable();
    } catch (err) {
      auditTableWrap.replaceChildren(el('div', { className: 'empty-state', text: `加载失败：${err.message}` }));
    }
  }

  // Tab 2: Snapshots
  const snapshotsWrap = el('div', { className: 'stack-sm' });
  const expandedSnapIds = new Set();

  async function loadSnapshotsView() {
    snapshotsWrap.replaceChildren(el('div', { className: 'empty-state', text: '加载快照列表中…' }));
    try {
      const data = await ctx.api('GET', '/api/snapshots?limit=50');
      const list = (data && data.snapshots) || [];
      if (!list.length) {
        snapshotsWrap.replaceChildren(el('div', { className: 'empty-state', text: '暂无写前快照记录。开启快照后，每次 write_file / edit_file / apply_patch 落盘前都会自动保存备份。' }));
        return;
      }
      snapshotsWrap.replaceChildren(
        ...list.map((snap) => {
          const isOpen = expandedSnapIds.has(snap.id);
          const fileSummary = (snap.files || []).map((f) => (f.toPath ? `${f.relativePath} → ${f.toPath}` : f.relativePath)).join(', ');
          return el('div', { className: 'card-sub stack-sm' },
            el('div', { className: 'approval-head' },
              el('div', { className: 'title-row' },
                el('span', { className: 'pill info mono', text: snap.tool }),
                el('strong', { className: 'mono', text: fileSummary || snap.id }),
                snap.clientName ? el('span', { className: 'pill', text: snap.clientName }) : null,
                snap.restoredAt ? el('span', { className: 'pill ok', text: `已于 ${formatTime(snap.restoredAt)} 回滚` }) : null
              ),
              el('div', { className: 'btn-row' },
                el('span', { className: 'muted-sm mono', text: formatTime(snap.ts) }),
                snap.diffPreview
                  ? el('button', {
                      className: 'btn sm',
                      type: 'button',
                      text: isOpen ? '收起 Diff' : '查看 Diff',
                      onClick: () => {
                        if (expandedSnapIds.has(snap.id)) expandedSnapIds.delete(snap.id);
                        else expandedSnapIds.add(snap.id);
                        loadSnapshotsView();
                      },
                    })
                  : null,
                el('button', {
                  className: 'btn danger-ghost sm',
                  type: 'button',
                  text: '回滚此快照',
                  onClick: async () => {
                    const done = await ctx.restoreSnapshot(snap.id);
                    if (done) loadSnapshotsView();
                  },
                })
              )
            ),
            el('div', { className: 'muted-sm mono break-all', text: `${snap.argsSummary || ''} · 快照 ID: ${snap.id} · ${snap.files ? snap.files.length : 0} 个文件` }),
            isOpen && snap.diffPreview ? renderDiffBlock(snap.diffPreview) : null
          );
        })
      );
    } catch (err) {
      snapshotsWrap.replaceChildren(el('div', { className: 'empty-state', text: `加载快照失败：${err.message}` }));
    }
  }

  // Tab 3: Host logs
  const sourceFilter = el('select', null,
    ['', 'mcp', 'panel', 'config', 'publishing', 'tunnel', 'oauth', 'security', 'workspace', 'admin'].map((s) =>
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
    tabSnapshots.classList.toggle('active', activeTab === 'snapshots');
    tabHost.classList.toggle('active', activeTab === 'host');
    tabTunnel.classList.toggle('active', activeTab === 'tunnel');

    if (activeTab === 'audit') {
      bodyHost.replaceChildren(
        el('div', { className: 'filter-bar' },
          el('div', { className: 'field' }, slotFilter),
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
    } else if (activeTab === 'snapshots') {
      bodyHost.replaceChildren(
        el('div', { className: 'btn-row' },
          el('button', { className: 'btn sm', type: 'button', text: '刷新快照', onClick: loadSnapshotsView })
        ),
        snapshotsWrap
      );
      loadSnapshotsView();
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

  tabAudit.addEventListener('click', () => switchTab('audit'));
  tabSnapshots.addEventListener('click', () => switchTab('snapshots'));
  tabHost.addEventListener('click', () => switchTab('host'));
  tabTunnel.addEventListener('click', () => switchTab('tunnel'));
  slotFilter.addEventListener('change', loadAudit);
  toolFilter.addEventListener('change', loadAudit);
  okFilter.addEventListener('change', loadAudit);
  sourceFilter.addEventListener('change', loadHostLogs);
  qInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadAudit(); });

  activeLogsAuditListener = (e) => {
    if (activeTab !== 'audit' || !e || !e.detail) return;
    if (slotFilter.value || toolFilter.value || okFilter.value || qInput.value.trim()) return;
    auditEntries = [e.detail, ...auditEntries.filter((x) => x.id !== e.detail.id)].slice(0, 100);
    renderAuditTable();
  };
  window.addEventListener('localmcp:audit', activeLogsAuditListener);

  const card = el('section', { className: 'card stack' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '日志、审计与快照' }),
        el('p', { className: 'card-desc mono', text: ctx.status.auditFile || '—' })
      ),
      el('div', { className: 'card-head-actions' },
        el('div', { className: 'subtabs' }, tabAudit, tabSnapshots, tabHost, tabTunnel)
      )
    ),
    bodyHost
  );

  root.replaceChildren(card);
  renderActiveTab();
}
