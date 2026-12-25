// LocalMCP Admin Dashboard main application shell, router, icons, theme, and MCP lifecycle controls.

import { apiRequest, readStoredToken, saveStoredToken, el, createIcon, copyText, renderDiffBlock, formatRemaining, openLocalFolderPicker, pendingFieldLabel } from './api.js';
import { renderOverviewView } from './views/overview.js';
import { renderNetworkView } from './views/network.js';
import { renderWorkspaceView } from './views/workspace.js';
import { renderSecurityView } from './views/security.js';
import { renderOAuthView } from './views/oauth.js';
import { renderLogsView } from './views/logs.js';
import { renderSettingsView } from './views/settings.js';

const ROUTES = {
  overview: { title: '总览', subtitle: 'MCP 运行状态、接入地址与关键指标', render: renderOverviewView },
  network: { title: '网络与公网发布', subtitle: '公网发布方式、穿透连通性自检与 MCP 服务监听设置', render: renderNetworkView },
  workspace: { title: '内核与工具', subtitle: '内置本地工作区或外部 MCP 内核接入，以及单工具启停与过滤', render: renderWorkspaceView },
  security: { title: '安全与防护', subtitle: '按当前 MCP 内核展示对应的网关通用防护与内置工作区防护', render: renderSecurityView },
  oauth: { title: 'OAuth 与凭证', subtitle: '已授权客户端管理、Owner Token 与管理令牌', render: renderOAuthView },
  logs: { title: '日志、审计与快照', subtitle: '工具调用审计、代码 Diff 与写前快照一键回滚', render: renderLogsView },
  settings: { title: '系统与配置', subtitle: '管理后台偏好与端口、审计日志、环境自检与配置文件管理', render: renderSettingsView },
};

const $ = (id) => document.getElementById(id);

const state = {
  route: 'overview',
  routeParams: {},
  status: null,
  busy: false,
  pollTimer: null,
  sseAbort: null,
  sseConnected: false,
  dismissedChangedAt: 0,
};

function mountNavIcons() {
  document.querySelectorAll('#mainNav .nav-item[data-icon]').forEach((item) => {
    const slot = item.querySelector('.nav-icon');
    if (slot) slot.replaceChildren(createIcon(item.dataset.icon));
  });
}

function initTheme() {
  let theme = '';
  try { theme = localStorage.getItem('localmcp.theme') || ''; } catch (_) { /* ignore */ }
  if (theme !== 'light' && theme !== 'dark') {
    theme = 'light';
  }
  applyTheme(theme);
}

function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem('localmcp.theme', theme); } catch (_) { /* ignore */ }
  const btn = $('btnTheme');
  if (btn) btn.textContent = theme === 'dark' ? '浅色' : '深色';
}

function toast(message, kind = 'ok') {
  const root = $('toastRoot');
  if (!root) return;
  const item = el('div', { className: `toast ${kind}`, text: message });
  root.appendChild(item);
  setTimeout(() => { item.remove(); }, 3400);
}

function confirmDialog(title, message) {
  return new Promise((resolve) => {
    const dlg = $('confirmDialog');
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    const btnOk = $('btnConfirmOk');
    const btnCancel = $('btnConfirmCancel');
    const cleanup = (val) => {
      btnOk.removeEventListener('click', onOk);
      btnCancel.removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);
    btnOk.addEventListener('click', onOk);
    btnCancel.addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
  });
}

function showAuthGate(message) {
  $('authGate').hidden = false;
  const errEl = $('authGateError');
  if (message) {
    errEl.textContent = message;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }
  $('authTokenInput').focus();
}

function hideAuthGate() {
  $('authGate').hidden = true;
  $('authGateError').hidden = true;
}

function syncGlobalChrome() {
  const st = state.status;
  if (!st) return;
  $('sidebarVersion').textContent = `v${st.version} · :${st.panelPort}`;

  const mcp = st.mcp || {};
  const running = mcp.running === true;
  const paused = running && mcp.paused === true;
  const pill = $('globalMcpPill');
  const dot = $('miniStatusDot');
  const miniText = $('miniStatusText');
  const miniSub = $('miniStatusSub');

  if (running) {
    pill.className = paused ? 'pill warn' : 'pill ok';
    pill.textContent = paused ? `已暂停 :${mcp.port}` : `运行中 :${mcp.port}`;
    dot.className = paused ? 'status-dot warn' : 'status-dot running';
    miniText.textContent = paused ? 'MCP 已暂停（隧道在线）' : 'MCP 运行中';
    miniSub.textContent = (st.tunnel && st.tunnel.publicMcpUrl) || mcp.endpointUrl || `127.0.0.1:${mcp.port}`;
  } else if (mcp.state === 'starting' || mcp.state === 'stopping') {
    pill.className = 'pill warn';
    pill.textContent = mcp.state === 'starting' ? '启动中…' : '停止中…';
    dot.className = 'status-dot warn';
    miniText.textContent = pill.textContent;
    miniSub.textContent = '请稍候';
  } else if (mcp.state === 'error') {
    pill.className = 'pill danger';
    pill.textContent = '启动异常';
    dot.className = 'status-dot error';
    miniText.textContent = 'MCP 启动失败';
    miniSub.textContent = mcp.lastError || '查看总览详情';
  } else {
    pill.className = 'pill';
    pill.textContent = '未启动';
    dot.className = 'status-dot';
    miniText.textContent = 'MCP 未启动';
    miniSub.textContent = `端口 :${st.config && st.config.mcp ? st.config.mcp.port : 8766}`;
  }

  $('btnGlobalStart').hidden = running;
  $('btnGlobalPause').hidden = !running;
  $('btnGlobalRestart').hidden = !running;
  $('btnGlobalStop').hidden = !running;
  $('btnGlobalKill').hidden = !running;
  $('btnGlobalStart').disabled = state.busy;
  $('btnGlobalPause').disabled = state.busy;
  $('btnGlobalPause').textContent = paused ? '恢复' : '暂停';
  $('btnGlobalRestart').disabled = state.busy;
  $('btnGlobalStop').disabled = state.busy;
  $('btnGlobalKill').disabled = state.busy;

  const pendingMcp = st.pendingMcpRestart || [];
  const pendingBanner = $('pendingBanner');
  if (running && pendingMcp.length > 0) {
    $('pendingBannerTitle').textContent = `有 ${pendingMcp.length} 项配置更改尚未生效`;
    $('pendingBannerText').textContent = `等待重启 MCP 生效：${pendingMcp.map(pendingFieldLabel).join('、')}`;
    pendingBanner.hidden = false;
  } else {
    pendingBanner.hidden = true;
  }

  const pendingPanel = st.pendingPanelRestart || [];
  $('panelRestartBanner').hidden = pendingPanel.length === 0;

  const changed = st.tunnelUrlChanged;
  const changedBanner = $('tunnelChangedBanner');
  if (changed && changed.publicMcpUrl && changed.changedAt && changed.changedAt !== state.dismissedChangedAt) {
    $('tunnelChangedUrl').textContent = changed.publicMcpUrl;
    changedBanner.hidden = false;
  } else {
    changedBanner.hidden = true;
  }

  renderLiveBanners();
}

function renderLiveBanners() {
  const st = state.status;
  const host = $('liveApprovalHost');
  const actBar = $('liveActivityBar');
  if (!st || !host || !actBar) return;

  const cards = [];

  // 1. Pending OAuth one-click approval cards
  const pendingOAuth = Array.isArray(st.pendingOAuth) ? st.pendingOAuth : [];
  for (const item of pendingOAuth) {
    cards.push(el('div', { className: 'approval-card oauth-card' },
      el('div', { className: 'approval-head' },
        el('div', { className: 'title-row' },
          el('span', { className: 'pill info', text: 'OAuth 授权请求' }),
          el('strong', { text: `${item.clientName || item.clientId} 请求连接本地工作区` })
        ),
        el('span', { className: 'muted-sm', text: `当前模式：${st.mode} · 剩余 ${formatRemaining(item.expiresAt)}` })
      ),
      el('div', { className: 'muted-sm mono break-all', text: `回调地址：${item.redirectUri}` }),
      el('div', { className: 'approval-foot' },
        el('span', { className: 'muted-sm', text: '点击一键批准后，浏览器同意页将自动跳转完成授权，无需复制粘贴 48 位 Owner Token。' }),
        el('div', { className: 'btn-row' },
          el('button', {
            className: 'btn danger-ghost sm',
            type: 'button',
            text: '拒绝',
            onClick: async () => {
              try {
                await apiRequest('POST', '/api/oauth/pending/resolve', { nonce: item.nonce, decision: 'deny' });
                toast(`已拒绝 ${item.clientName} 的授权请求`, 'warn');
                await refresh({ rerender: state.route === 'oauth' });
              } catch (err) { toast(err.message, 'err'); }
            },
          }),
          el('button', {
            className: 'btn primary sm',
            type: 'button',
            text: '一键批准',
            onClick: async () => {
              try {
                await apiRequest('POST', '/api/oauth/pending/resolve', { nonce: item.nonce, decision: 'approve' });
                toast(`已一键批准 ${item.clientName}`, 'ok');
                await refresh({ rerender: state.route === 'oauth' || state.route === 'overview' });
              } catch (err) { toast(err.message, 'err'); }
            },
          })
        )
      )
    ));
  }

  // 2. Pending Human-in-the-Loop tool approval cards
  const pendingApprovals = Array.isArray(st.pendingApprovals) ? st.pendingApprovals : [];
  for (const reqItem of pendingApprovals) {
    const reasonInput = el('input', {
      type: 'text',
      className: 'approval-reason',
      placeholder: '可选：拒绝时附一句修改意见返回给网页 AI…',
    });
    cards.push(el('div', { className: 'approval-card' },
      el('div', { className: 'approval-head' },
        el('div', { className: 'title-row' },
          el('span', { className: 'pill warn', text: '等待本地审批' }),
          el('strong', { className: 'mono', text: reqItem.tool }),
          reqItem.clientName ? el('span', { className: 'pill', text: reqItem.clientName }) : null
        ),
        el('span', { className: 'muted-sm', text: `剩余 ${formatRemaining(reqItem.expiresAt)}` })
      ),
      el('div', { className: 'mono muted-sm break-all', text: reqItem.argsSummary }),
      reqItem.command
        ? el('pre', { className: 'code-box', text: `$ ${reqItem.command}\n(cwd: ${reqItem.cwd || reqItem.workspace})` })
        : (reqItem.diffPreview
          ? renderDiffBlock(reqItem.diffPreview)
          : (reqItem.argsPreview ? el('pre', { className: 'code-box', text: reqItem.argsPreview }) : null)),
      el('div', { className: 'approval-foot' },
        reasonInput,
        el('div', { className: 'btn-row' },
          el('button', {
            className: 'btn danger-ghost sm',
            type: 'button',
            text: '拒绝',
            onClick: async () => {
              try {
                await apiRequest('POST', '/api/approvals/resolve', { id: reqItem.id, decision: 'deny', reason: reasonInput.value.trim() });
                toast(`已拒绝 ${reqItem.tool}`, 'warn');
              } catch (err) { toast(err.message, 'err'); }
            },
          }),
          el('button', {
            className: 'btn primary sm',
            type: 'button',
            text: '允许执行',
            onClick: async () => {
              try {
                await apiRequest('POST', '/api/approvals/resolve', { id: reqItem.id, decision: 'approve' });
                toast(`已批准执行 ${reqItem.tool}`, 'ok');
              } catch (err) { toast(err.message, 'err'); }
            },
          })
        )
      )
    ));
  }

  host.replaceChildren(...cards);
  host.hidden = cards.length === 0;

  // 3. In-flight active tool calls bar
  const active = Array.isArray(st.activeCalls) ? st.activeCalls : [];
  if (active.length === 0) {
    actBar.hidden = true;
    actBar.replaceChildren();
  } else {
    actBar.replaceChildren(
      el('span', { className: 'muted-sm', text: `正在执行 (${active.length})：` }),
      ...active.map((c) => el('span', { className: 'activity-chip' },
        el('span', { className: 'pulse-dot' }),
        el('span', { className: 'mono', text: `${c.tool}` }),
        el('span', { className: 'muted-sm', text: c.argsSummary ? c.argsSummary.slice(0, 48) : '' }),
        c.canAbort
          ? el('button', {
              className: 'btn danger-ghost sm',
              type: 'button',
              text: '终止',
              onClick: async () => {
                try {
                  await apiRequest('POST', '/api/activity/abort', { auditId: c.auditId });
                  toast(`已请求终止 ${c.tool}`, 'warn');
                } catch (err) { toast(err.message, 'err'); }
              },
            })
          : null
      ))
    );
    actBar.hidden = false;
  }
}

async function restoreSnapshotWithConfirm(snapshotId) {
  const ok = await confirmDialog('回滚此次文件修改？', `将把快照 ${snapshotId} 涉及的文件恢复为 AI 修改前的原始字节内容。`);
  if (!ok) return false;
  try {
    const res = await apiRequest('POST', '/api/snapshots/restore', { snapshotId, force: false });
    toast(`已回滚 ${res.restored ? res.restored.length : 1} 个文件`, 'ok');
    await refresh({ rerender: true });
    return true;
  } catch (err) {
    if (err && err.code === 'SNAPSHOT_CONFLICT') {
      const forceOk = await confirmDialog('检测到文件后续改动，是否强制回滚？', err.message);
      if (!forceOk) return false;
      try {
        const res2 = await apiRequest('POST', '/api/snapshots/restore', { snapshotId, force: true });
        toast(`已强制回滚 ${res2.restored ? res2.restored.length : 1} 个文件`, 'warn');
        await refresh({ rerender: true });
        return true;
      } catch (err2) {
        toast(`回滚失败：${err2.message}`, 'err');
        return false;
      }
    }
    toast(`回滚失败：${err.message}`, 'err');
    return false;
  }
}

function parseRouteFromHash() {
  const hash = location.hash || '';
  const m = /#\/([a-z0-9_-]+)(?:\?([^#]*))?/i.exec(hash);
  const candidate = m ? m[1].toLowerCase() : 'overview';
  const route = ROUTES[candidate] ? candidate : 'overview';
  const params = {};
  if (m && m[2]) {
    const sp = new URLSearchParams(m[2]);
    for (const [k, v] of sp.entries()) params[k] = v;
  }
  return { route, params };
}

function navigate(routeName, params = {}) {
  const target = ROUTES[routeName] ? routeName : 'overview';
  const qs = new URLSearchParams(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '')).toString();
  const nextHash = qs ? `#/${target}?${qs}` : `#/${target}`;
  state.routeParams = { ...(params || {}) };
  if (location.hash !== nextHash) {
    location.hash = nextHash;
  } else {
    state.route = target;
    renderCurrentView();
  }
  $('sidebar').classList.remove('open');
}

function renderCurrentView() {
  const parsed = parseRouteFromHash();
  state.routeParams = parsed.params;
  const def = ROUTES[state.route] || ROUTES.overview;
  $('pageTitle').textContent = def.title;
  $('pageSubtitle').textContent = def.subtitle;

  document.querySelectorAll('#mainNav .nav-item').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === state.route);
  });

  if (!state.status) return;
  const ctx = {
    status: state.status,
    routeParams: { ...(state.routeParams || {}) },
    api: (method, pathname, body) => apiRequest(method, pathname, body),
    toast,
    confirm: confirmDialog,
    refresh,
    navigate,
    controlMcp,
    pauseOrResumeMcp,
    triggerKillSwitch,
    openFolderPicker: (opts) => openLocalFolderPicker(ctx, opts),
    restoreSnapshot: restoreSnapshotWithConfirm,
  };
  def.render($('viewRoot'), ctx);
}

async function refresh({ rerender = true } = {}) {
  try {
    const data = await apiRequest('GET', '/api/status');
    state.status = data;
    hideAuthGate();
    syncGlobalChrome();
    if (rerender) renderCurrentView();
    return true;
  } catch (err) {
    if (err && err.status === 401) {
      showAuthGate(readStoredToken() ? '当前缓存的 Admin Token 无效或已重置，请重新输入。' : '');
      return false;
    }
    toast(`获取状态失败：${err.message}`, 'err');
    return false;
  }
}

async function controlMcp(action) {
  if (state.busy) return;
  state.busy = true;
  syncGlobalChrome();
  const labels = { start: '启动 MCP', stop: '停止 MCP', restart: '重启 MCP' };
  try {
    const res = await apiRequest('POST', `/api/mcp/${action}`, {});
    if (res && res.status) state.status = res.status;
    toast(`${labels[action] || action}成功`, 'ok');
    syncGlobalChrome();
    renderCurrentView();
  } catch (err) {
    toast(`${labels[action] || action}失败：${err.message}`, 'err');
    await refresh();
  } finally {
    state.busy = false;
    syncGlobalChrome();
  }
}

async function pauseOrResumeMcp() {
  if (state.busy || !state.status || !state.status.mcp || !state.status.mcp.running) return;
  const paused = state.status.mcp.paused === true;
  state.busy = true;
  syncGlobalChrome();
  try {
    const res = await apiRequest('POST', paused ? '/api/mcp/resume' : '/api/mcp/pause', {});
    if (res && res.status) state.status = res.status;
    toast(paused ? 'MCP 已恢复响应' : 'MCP 已暂停响应（托管隧道保持在线，公网地址不变）', paused ? 'ok' : 'warn');
    syncGlobalChrome();
    if (state.route === 'overview') renderCurrentView();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.busy = false;
    syncGlobalChrome();
  }
}

async function triggerKillSwitch() {
  const ok = await confirmDialog(
    '触发紧急熔断（Kill Switch）？',
    '将立即中止所有在途命令与工具调用、暂停 MCP 响应（隧道不断线）、拒绝全部待审批请求，并强制切回只读安全模式。'
  );
  if (!ok) return;
  state.busy = true;
  syncGlobalChrome();
  try {
    const res = await apiRequest('POST', '/api/mcp/kill-switch', {});
    if (res && res.status) state.status = res.status;
    toast(`已熔断：中止 ${res.aborted || 0} 个任务并切回只读模式`, 'warn');
    syncGlobalChrome();
    renderCurrentView();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    state.busy = false;
    syncGlobalChrome();
  }
}

async function connectEventStream() {
  if (state.sseAbort) {
    try { state.sseAbort.abort(); } catch (_) { /* ignore */ }
  }
  const token = readStoredToken();
  if (!token) return;
  const controller = new AbortController();
  state.sseAbort = controller;
  try {
    const res = await fetch('/api/events', {
      method: 'GET',
      headers: { 'x-localmcp-admin': token, Accept: 'text/event-stream' },
      credentials: 'same-origin',
      signal: controller.signal,
    });
    if (!res.ok || !res.body) return;
    state.sseConnected = true;
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let curEvent = 'message';
    let curData = [];

    const dispatch = (evtName, raw) => {
      if (!raw) return;
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_) { return; }
      if (evtName === 'status') {
        const prevRunning = state.status && state.status.mcp && state.status.mcp.running;
        const prevPaused = state.status && state.status.mcp && state.status.mcp.paused;
        state.status = parsed;
        syncGlobalChrome();
        if (state.route === 'overview' && (prevRunning !== (parsed.mcp && parsed.mcp.running) || prevPaused !== (parsed.mcp && parsed.mcp.paused))) {
          renderCurrentView();
        }
      } else if (evtName === 'activity') {
        if (state.status) state.status.activeCalls = Array.isArray(parsed) ? parsed : [];
        renderLiveBanners();
      } else if (evtName === 'approvals') {
        if (state.status) state.status.pendingApprovals = Array.isArray(parsed) ? parsed : [];
        renderLiveBanners();
        if (Array.isArray(parsed) && parsed.length > 0) toast(`有 ${parsed.length} 条工具调用等待本地审批`, 'warn');
      } else if (evtName === 'oauth_pending') {
        if (state.status) state.status.pendingOAuth = Array.isArray(parsed) ? parsed : [];
        renderLiveBanners();
        if (Array.isArray(parsed) && parsed.length > 0) toast('检测到新的网页 AI OAuth 连接授权请求', 'ok');
      } else if (evtName === 'tunnel_url_changed') {
        if (state.status) state.status.tunnelUrlChanged = parsed;
        syncGlobalChrome();
        toast('随机隧道重连后公网地址已变更，请更新网页 AI 连接器', 'warn');
      } else if (evtName === 'audit') {
        window.dispatchEvent(new CustomEvent('localmcp:audit', { detail: parsed }));
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line === '') {
          if (curData.length) dispatch(curEvent, curData.join('\n'));
          curEvent = 'message';
          curData = [];
        } else if (line.startsWith('event:')) {
          curEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          curData.push(line.slice(5).trim());
        }
      }
    }
  } catch (_) {
    /* reconnect below */
  } finally {
    state.sseConnected = false;
    if (state.sseAbort === controller) {
      setTimeout(() => {
        if ($('authGate').hidden) connectEventStream();
      }, 3000);
    }
  }
}

function bindEvents() {
  window.addEventListener('hashchange', () => {
    readStoredToken();
    const parsed = parseRouteFromHash();
    const sameRoute = parsed.route === state.route && JSON.stringify(parsed.params) === JSON.stringify(state.routeParams);
    if (!sameRoute) {
      state.route = parsed.route;
      state.routeParams = parsed.params;
      renderCurrentView();
    }
  });

  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  $('btnRefresh').addEventListener('click', () => refresh({ rerender: true }));
  $('btnGlobalStart').addEventListener('click', () => controlMcp('start'));
  $('btnGlobalPause').addEventListener('click', () => pauseOrResumeMcp());
  $('btnGlobalRestart').addEventListener('click', () => controlMcp('restart'));
  $('btnGlobalStop').addEventListener('click', () => controlMcp('stop'));
  $('btnGlobalKill').addEventListener('click', () => triggerKillSwitch());
  $('btnApplyRestart').addEventListener('click', () => controlMcp('restart'));
  $('btnCopyChangedUrl').addEventListener('click', () => {
    const url = state.status && state.status.tunnelUrlChanged && state.status.tunnelUrlChanged.publicMcpUrl;
    if (url) copyText(url, toast, '已复制新的公网 MCP 地址');
  });
  $('btnDismissChangedUrl').addEventListener('click', () => {
    if (state.status && state.status.tunnelUrlChanged) {
      state.dismissedChangedAt = state.status.tunnelUrlChanged.changedAt || Date.now();
    }
    $('tunnelChangedBanner').hidden = true;
  });

  $('btnOpenNav').addEventListener('click', () => $('sidebar').classList.add('open'));
  $('btnCloseNav').addEventListener('click', () => $('sidebar').classList.remove('open'));

  const submitAuth = async () => {
    const tok = $('authTokenInput').value.trim();
    if (!tok) {
      $('authGateError').textContent = '请输入 Admin Token。';
      $('authGateError').hidden = false;
      return;
    }
    saveStoredToken(tok);
    const ok = await refresh({ rerender: true });
    if (ok) {
      $('authTokenInput').value = '';
      toast('验证成功，已进入 LocalMCP 管理后台', 'ok');
      connectEventStream();
    }
  };
  $('btnAuthSubmit').addEventListener('click', submitAuth);
  $('authTokenInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitAuth();
  });
}

async function boot() {
  mountNavIcons();
  initTheme();
  readStoredToken();
  const initialRoute = parseRouteFromHash();
  state.route = initialRoute.route;
  state.routeParams = initialRoute.params;
  bindEvents();
  const ok = await refresh({ rerender: true });
  if (ok) connectEventStream();

  state.pollTimer = setInterval(async () => {
    if (document.hidden || !$('authGate').hidden || state.busy || state.sseConnected) return;
    const prevRunning = state.status && state.status.mcp && state.status.mcp.running;
    try {
      const data = await apiRequest('GET', '/api/status');
      state.status = data;
      syncGlobalChrome();
      const nowRunning = data && data.mcp && data.mcp.running;
      if (state.route === 'overview' && prevRunning !== nowRunning) {
        renderCurrentView();
      }
    } catch (_) { /* ignore transient background poll errors */ }
  }, 10000);
}

boot();
