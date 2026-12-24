// Overview Dashboard view: service control, public MCP access card, key metrics, recent audit preview.

import { el, maskSecret, copyText, formatDuration, formatTime, modeLabel, providerLabel } from '../api.js';

export function renderOverviewView(root, ctx) {
  const st = ctx.status;
  const mcp = st.mcp || {};
  const running = mcp.running === true;
  const tunnel = st.tunnel || {};
  const cfg = st.config || {};
  const pubCfg = cfg.publishing || {};

  const publicMcpUrl = tunnel.publicMcpUrl
    || (pubCfg.publicBaseUrl ? `${pubCfg.publicBaseUrl.replace(/\/+$/, '')}/mcp` : '');

  const stateBadge = running
    ? el('span', { className: 'pill ok', text: '运行中' })
    : (mcp.state === 'error'
      ? el('span', { className: 'pill danger', text: '启动失败' })
      : el('span', { className: 'pill', text: '已停止' }));

  const actions = el('div', { className: 'card-head-actions' },
    !running
      ? el('button', {
          id: 'btnOverviewStart',
          className: 'btn primary sm',
          type: 'button',
          text: '启动 MCP',
          onClick: () => ctx.controlMcp('start'),
        })
      : [
          el('button', {
            id: 'btnOverviewRestart',
            className: 'btn sm',
            type: 'button',
            text: '重启',
            onClick: () => ctx.controlMcp('restart'),
          }),
          el('button', {
            id: 'btnOverviewStop',
            className: 'btn danger-ghost sm',
            type: 'button',
            text: '停止',
            onClick: () => ctx.controlMcp('stop'),
          }),
        ],
    tunnel.managed && running
      ? el('button', {
          id: 'btnReconnect',
          className: 'btn sm',
          type: 'button',
          text: '重连隧道',
          onClick: async () => {
            try {
              await ctx.api('POST', '/api/tunnel/reconnect', {});
              ctx.toast('已请求重连隧道', 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
            }
          },
        })
      : null,
    el('button', {
      className: 'btn sm',
      type: 'button',
      text: '网络配置',
      onClick: () => ctx.navigate('network'),
    })
  );

  let revealed = false;
  const tokInput = el('input', {
    id: 'overviewOwnerToken',
    type: 'text',
    className: 'mono',
    readOnly: true,
    value: maskSecret(st.ownerToken),
  });
  const btnReveal = el('button', {
    className: 'btn',
    type: 'button',
    text: '显示',
    onClick: () => {
      revealed = !revealed;
      tokInput.value = revealed ? (st.ownerToken || '') : maskSecret(st.ownerToken);
      btnReveal.textContent = revealed ? '隐藏' : '显示';
    },
  });

  const heroCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '服务接入' }),
          stateBadge
        ),
        el('p', {
          className: 'card-desc',
          text: running
            ? `MCP 监听 ${mcp.host}:${mcp.port}（已运行 ${formatDuration(Date.now() - (mcp.startedAt || Date.now()))}）· 管理后台 ${st.panelBaseUrl}`
            : `MCP 当前未启动 · 已配置监听 ${cfg.mcp ? `${cfg.mcp.host}:${cfg.mcp.port}` : '127.0.0.1:8766'}`,
        })
      ),
      actions
    ),
    el('div', { className: 'stack' },
      mcp.lastError
        ? el('div', { className: 'banner danger banner-inline' },
            el('div', { className: 'banner-body' },
              el('strong', { text: '启动失败：' }),
              el('span', { text: mcp.lastError })
            ))
        : null,
      el('div', { className: 'grid-2' },
        el('div', { className: 'field' },
          el('label', { text: `公网 MCP 地址（${providerLabel(pubCfg.provider)}）` }),
          el('div', { className: 'input-group' },
            el('input', {
              id: 'overviewPublicUrl',
              type: 'text',
              className: 'mono',
              readOnly: true,
              value: publicMcpUrl || '',
              placeholder: '未配置公网地址，请前往「网络与公网发布」设置',
            }),
            el('button', {
              className: 'btn primary',
              type: 'button',
              disabled: !publicMcpUrl,
              text: '复制',
              onClick: () => copyText(publicMcpUrl, ctx.toast, '已复制公网 MCP 地址'),
            })
          ),
          el('div', {
            className: 'hint',
            text: mcp.endpointUrl
              ? `本机地址：${mcp.endpointUrl}`
              : '将公网 HTTPS 地址填入 Gemini / ChatGPT / Claude 的自定义连接器。',
          })
        ),
        el('div', { className: 'field' },
          el('label', { text: 'Workspace Owner Token' }),
          el('div', { className: 'input-group' },
            tokInput,
            btnReveal,
            el('button', {
              id: 'btnCopyOwnerToken',
              className: 'btn',
              type: 'button',
              text: '复制',
              onClick: () => copyText(st.ownerToken, ctx.toast, '已复制完整 Owner Token'),
            })
          ),
          el('div', { className: 'hint', text: '用于 OAuth 同意页授权；复制按钮始终复制完整 48 位令牌。' })
        )
      )
    )
  );

  // Risk banner (only shown when a protection is lowered)
  const risks = [];
  if (st.mode === 'full') risks.push('完整模式已开启（允许执行本机命令）');
  if (!st.sandboxEnabled) risks.push('路径沙箱已关闭');
  if (!st.sensitiveFilter) risks.push('敏感路径过滤已关闭');
  if (cfg.mcp && cfg.mcp.authEnabled === false) risks.push('MCP 认证已关闭');

  const riskBanner = risks.length > 0
    ? el('div', { className: 'banner warn banner-inline' },
        el('div', { className: 'banner-body' },
          el('strong', { text: '安全提示：' }),
          el('span', { text: risks.join(' · ') })
        ),
        el('button', { className: 'btn sm', type: 'button', text: '安全设置', onClick: () => ctx.navigate('security') }))
    : null;

  // Metrics row
  const oauthSummary = st.oauthSummary || { clientCount: 0, accessTokenCount: 0, refreshTokenCount: 0 };
  const wsName = (st.workspaceRoot || '').split(/[\\/]/).filter(Boolean).pop() || st.workspaceRoot || '—';

  const metrics = el('section', { className: 'grid-4' },
    el('div', { className: 'stat-card' },
      el('div', { className: 'stat-label', text: '端口（MCP / 面板）' }),
      el('div', { className: 'stat-value mono', text: `${running ? mcp.port : (cfg.mcp ? cfg.mcp.port : 8766)} / ${st.panelPort}` }),
      el('div', { className: 'stat-sub', text: running ? `活跃会话 ${mcp.activeSessions || 0}` : 'MCP 待机中' })
    ),
    el('div', { className: 'stat-card' },
      el('div', { className: 'stat-label', text: '权限模式' }),
      el('div', { className: 'stat-value', text: modeLabel(st.mode) }),
      el('div', { className: 'stat-sub', text: `启用 ${(st.tools || []).length} / ${(st.allToolNames || []).length || 10} 个工具` })
    ),
    el('div', { className: 'stat-card' },
      el('div', { className: 'stat-label', text: '当前工作区' }),
      el('div', { className: 'stat-value mono', title: st.workspaceRoot, text: wsName }),
      el('div', { className: 'stat-sub mono', title: st.workspaceRoot, text: st.workspaceRoot })
    ),
    el('div', { className: 'stat-card' },
      el('div', { className: 'stat-label', text: 'OAuth 客户端' }),
      el('div', { className: 'stat-value', text: `${oauthSummary.clientCount}` }),
      el('div', { className: 'stat-sub', text: `Access ${oauthSummary.accessTokenCount} · Refresh ${oauthSummary.refreshTokenCount}` })
    )
  );

  // Recent audit card
  const auditBody = el('div', { className: 'table-wrap' },
    el('div', { className: 'empty-state', text: '加载中…' })
  );
  const recentCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '近期工具调用' }),
        el('p', { className: 'card-desc', text: '展示最近 6 条工具调用记录' })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', { className: 'btn sm', type: 'button', text: '查看全部', onClick: () => ctx.navigate('logs') })
      )
    ),
    auditBody
  );

  root.replaceChildren(heroCard, ...(riskBanner ? [riskBanner] : []), metrics, recentCard);

  ctx.api('GET', '/api/audit?limit=6').then((data) => {
    const entries = (data && data.entries) || [];
    if (!entries.length) {
      auditBody.replaceChildren(el('div', { className: 'empty-state', text: '暂无工具调用记录。启动 MCP 并在网页 AI 中连接后，这里将实时展示调用轨迹。' }));
      return;
    }
    const table = el('table', { className: 'data-table' },
      el('thead', null,
        el('tr', null,
          el('th', { text: '时间' }),
          el('th', { text: '工具' }),
          el('th', { text: '参数摘要' }),
          el('th', { text: '耗时' }),
          el('th', { className: 'col-right', text: '结果' })
        )
      ),
      el('tbody', null,
        entries.map((item) => el('tr', null,
          el('td', { className: 'mono cell-nowrap', text: formatTime(item.ts) }),
          el('td', { className: 'mono', text: item.tool || '—' }),
          el('td', { className: 'mono cell-clip', title: item.argsSummary || '', text: item.argsSummary || '—' }),
          el('td', { className: 'cell-nowrap', text: `${item.durationMs ?? 0}ms` }),
          el('td', { className: 'col-right' },
            el('span', { className: item.ok ? 'pill ok' : 'pill danger', text: item.ok ? '成功' : (item.errorCode || '失败') })
          )
        ))
      )
    );
    auditBody.replaceChildren(table);
  }).catch(() => {
    auditBody.replaceChildren(el('div', { className: 'empty-state', text: '读取审计记录失败。' }));
  });
}
