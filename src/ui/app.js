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

const STATUS_POLL_INTERVAL_MS = 10000;
const STATUS_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
const SSE_IDLE_TIMEOUT_MS = 60000;
const SSE_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000];
const SSE_MAX_CONNECTIONS = 3;
const SSE_LOCK_PREFIX = 'localmcp.panel.sse.';

const $ = (id) => document.getElementById(id);

const state = {
  route: 'overview',
  routeParams: {},
  status: null,
  busy: false,
  viewRenderedOnce: false,
  viewDirty: false,
  pollTimer: null,
  refreshInFlight: null,
  refreshAbort: null,
  refreshGeneration: 0,
  pendingRerenderOnRefresh: false,
  statusFailures: 0,
  lastError: null,
  nextRetryAt: 0,
  sseAbort: null,
  sseReader: null,
  sseReconnectTimer: null,
  sseGeneration: 0,
  sseActiveConnId: 0,
  sseConnected: false,
  sseConnecting: false,
  sseFailures: 0,
  sseSuspended: false,
  sseSlotStandby: false,
  sseHeldSlot: null,
  sseReleaseLock: null,
  sseLocksUnavailable: false,
  authRequired: false,
  bootFinished: false,
  dismissedChangedAt: 0,
};

function backoffDelayMs(delays, failures) {
  const idx = Math.min(delays.length - 1, Math.max(0, failures - 1));
  return delays[idx];
}

function isAuthGateHidden() {
  const gate = $('authGate');
  return !gate || gate.hidden;
}

function canRunBackground() {
  return !document.hidden && !state.sseSuspended && !state.authRequired && isAuthGateHidden();
}

function hasActiveUserEdit(root) {
  if (!root) return false;
  const active = document.activeElement;
  if (active && typeof root.contains === 'function' && root.contains(active) && !active.readOnly && !active.disabled) {
    const activeTag = (active.tagName || '').toUpperCase();
    if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || active.isContentEditable) {
      return true;
    }
  }
  if (state.viewDirty) return true;
  if (typeof root.querySelector === 'function' && root.querySelector('.dirty-hint')) {
    return true;
  }
  if (typeof root.querySelectorAll === 'function') {
    const fields = root.querySelectorAll('input, textarea');
    for (const node of fields) {
      if (!node || node.readOnly || node.disabled) continue;
      const type = (node.type || '').toLowerCase();
      if (type === 'hidden' || type === 'button' || type === 'submit' || type === 'reset') continue;
      if (type === 'checkbox' || type === 'radio') {
        if ('defaultChecked' in node && node.checked !== node.defaultChecked) return true;
      } else if ('defaultValue' in node && node.value !== node.defaultValue) {
        return true;
      }
    }
  }
  return false;
}

function syncRouteHeader() {
  const parsed = parseRouteFromHash();
  state.routeParams = parsed.params;
  const def = ROUTES[state.route] || ROUTES.overview;
  const titleEl = $('pageTitle');
  const subEl = $('pageSubtitle');
  if (titleEl) titleEl.textContent = def.title;
  if (subEl) subEl.textContent = def.subtitle;

  document.querySelectorAll('#mainNav .nav-item').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === state.route);
  });
}

function syncConnectionBanner() {
  const banner = $('connectionBanner');
  if (!banner) return;
  if (!state.status || state.authRequired || !isAuthGateHidden()) {
    banner.hidden = true;
    return;
  }
  if (state.statusFailures > 0 && state.lastError) {
    const sec = state.nextRetryAt > Date.now()
      ? Math.max(1, Math.ceil((state.nextRetryAt - Date.now()) / 1000))
      : null;
    $('connectionBannerTitle').textContent = state.lastError.isTimeout ? '后台状态请求超时' : '后台连接异常';
    $('connectionBannerText').textContent = sec
      ? `${state.lastError.message}（将在 ${sec} 秒后自动重试，第 ${state.statusFailures} 次）`
      : `${state.lastError.message}（正在准备重试）`;
    banner.hidden = false;
    return;
  }
  banner.hidden = true;
}

function renderBootError(err, retryDelayMs) {
  const root = $('viewRoot');
  if (!root || state.status) return;
  syncRouteHeader();
  const title = err?.isTimeout ? '连接 LocalMCP 管理后台超时' : '无法连接到 LocalMCP 管理后台';
  const detail = err?.message || '读取服务状态失败，请确认管理后台仍在运行。';
  const retrySec = retryDelayMs > 0 ? Math.max(1, Math.ceil(retryDelayMs / 1000)) : 0;
  const hint = document.hidden ? '切回此标签页后将立即重试。'
    : `将在 ${retrySec} 秒后自动重试（第 ${state.statusFailures} 次失败），也可立即重试或刷新页面。`;

  const retryBtn = el('button', {
    id: 'btnBootRetry',
    className: 'btn primary sm',
    type: 'button',
    text: '立即重试',
    onClick: () => resumeAndVerify('manual-boot-retry'),
  });
  const reloadLink = el('a', {
    id: 'btnBootReload',
    className: 'btn sm',
    href: '',
    text: '刷新页面',
  });

  root.replaceChildren(
    el('section', { id: 'bootErrorState', className: 'card boot-state', role: 'alert' },
      el('div', { className: 'boot-state-copy' },
        el('h2', { className: 'card-title', text: title }),
        el('p', { className: 'card-desc', text: detail })
      ),
      el('p', { className: 'muted-sm', text: hint }),
      el('div', { className: 'btn-row' }, retryBtn, reloadLink)
    )
  );
}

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

  // Preserve any in-progress approval rejection reason input & focus across live refreshes.
  const preservedReasons = new Map();
  let focusedApprovalId = null;
  let focusedSelStart = null;
  let focusedSelEnd = null;
  if (typeof host.querySelectorAll === 'function') {
    const existingInputs = host.querySelectorAll('input[data-approval-id]');
    for (const input of existingInputs) {
      const aid = input && input.dataset ? input.dataset.approvalId : '';
      if (!aid) continue;
      if (input.value) preservedReasons.set(aid, input.value);
      if (document.activeElement === input) {
        focusedApprovalId = aid;
        focusedSelStart = typeof input.selectionStart === 'number' ? input.selectionStart : null;
        focusedSelEnd = typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
      }
    }
  }

  let inputToRefocus = null;
  // 2. Pending Human-in-the-Loop tool approval cards
  const pendingApprovals = Array.isArray(st.pendingApprovals) ? st.pendingApprovals : [];
  for (const reqItem of pendingApprovals) {
    const preserved = preservedReasons.get(String(reqItem.id)) || '';
    const reasonInput = el('input', {
      type: 'text',
      className: 'approval-reason',
      placeholder: '可选：拒绝时附一句修改意见返回给网页 AI…',
      dataset: { approvalId: String(reqItem.id) },
    });
    if (preserved) reasonInput.value = preserved;
    if (focusedApprovalId && String(reqItem.id) === focusedApprovalId) {
      inputToRefocus = reasonInput;
    }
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
  if (inputToRefocus && typeof inputToRefocus.focus === 'function') {
    inputToRefocus.focus();
    if (focusedSelStart !== null && focusedSelEnd !== null && typeof inputToRefocus.setSelectionRange === 'function') {
      try { inputToRefocus.setSelectionRange(focusedSelStart, focusedSelEnd); } catch (_) { /* ignore */ }
    }
  }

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
    if (err && err.isTimeout) {
      toast(`回滚等待响应超时，服务端可能仍在执行；请先刷新确认文件状态`, 'warn');
      await refresh({ rerender: false, source: 'post-timeout' });
      return false;
    }
    if (err && err.code === 'SNAPSHOT_CONFLICT') {
      const forceOk = await confirmDialog('检测到文件后续改动，是否强制回滚？', err.message);
      if (!forceOk) return false;
      try {
        const res2 = await apiRequest('POST', '/api/snapshots/restore', { snapshotId, force: true });
        toast(`已强制回滚 ${res2.restored ? res2.restored.length : 1} 个文件`, 'warn');
        await refresh({ rerender: true });
        return true;
      } catch (err2) {
        if (err2 && err2.isTimeout) {
          toast('强制回滚等待响应超时，服务端可能仍在执行；请先刷新确认文件状态', 'warn');
          await refresh({ rerender: false, source: 'post-timeout' });
          return false;
        }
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
  syncRouteHeader();
  const def = ROUTES[state.route] || ROUTES.overview;

  if (!state.status) return;
  state.viewDirty = false;
  const ctx = {
    status: state.status,
    routeParams: { ...(state.routeParams || {}) },
    api: (method, pathname, body, options) => apiRequest(method, pathname, body, undefined, options),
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
  state.viewRenderedOnce = true;
}

function clearStatusTimer() {
  if (state.pollTimer !== null) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
  }
}

function scheduleStatusPoll(delayMs) {
  clearStatusTimer();
  if (!canRunBackground()) return;
  let nextDelay = delayMs;
  if (!Number.isFinite(nextDelay) || nextDelay < 0) {
    if (state.statusFailures > 0) {
      nextDelay = backoffDelayMs(STATUS_RETRY_DELAYS_MS, state.statusFailures);
    } else if (!state.sseConnected) {
      nextDelay = STATUS_POLL_INTERVAL_MS;
    } else {
      return;
    }
  }
  state.pollTimer = setTimeout(() => {
    state.pollTimer = null;
    if (!canRunBackground()) return;
    if (state.statusFailures === 0 && state.sseConnected) return;
    refresh({ rerender: !state.viewRenderedOnce, source: state.statusFailures > 0 ? 'retry' : 'poll' });
  }, nextDelay);
}

function handleAuthFailure(message) {
  state.authRequired = true;
  state.statusFailures = 0;
  state.lastError = null;
  state.nextRetryAt = 0;
  clearStatusTimer();
  abortCurrentSse();
  syncConnectionBanner();
  showAuthGate(message);
}

function cancelStreamSafely(streamOrReader) {
  if (streamOrReader && typeof streamOrReader.cancel === 'function') {
    try { streamOrReader.cancel().catch(() => {}); } catch (_) { /* ignore */ }
  }
}

function canUseWebLocks() {
  return !state.sseLocksUnavailable
    && typeof navigator !== 'undefined'
    && navigator.locks
    && typeof navigator.locks.request === 'function';
}

function releaseSseLock() {
  const release = state.sseReleaseLock;
  state.sseReleaseLock = null;
  state.sseHeldSlot = null;
  if (release) {
    try { release(); } catch (_) { /* ignore */ }
  }
}

async function acquireSseSlot(connId) {
  if (state.sseHeldSlot !== null) return { mode: 'held', slot: state.sseHeldSlot };
  if (!canUseWebLocks()) return { mode: 'unlocked', slot: null };

  for (let slot = 0; slot < SSE_MAX_CONNECTIONS; slot++) {
    if (state.sseActiveConnId !== connId || state.sseSuspended || !canRunBackground()) {
      return { mode: 'aborted', slot: null };
    }
    const lockName = `${SSE_LOCK_PREFIX}${slot}`;
    let granted = false;
    let releaseFn = null;
    let settled = false;

    const outcome = await new Promise((resolve) => {
      const lockCallback = (lock) => {
        if (!lock || state.sseActiveConnId !== connId || state.sseSuspended || !canRunBackground()) {
          resolve(false);
          return undefined;
        }
        granted = true;
        return new Promise((done) => {
          releaseFn = () => {
            if (settled) return;
            settled = true;
            done();
          };
          resolve(true);
        });
      };

      let reqPromise;
      try {
        reqPromise = navigator.locks.request(
          lockName,
          { mode: 'exclusive', ifAvailable: true },
          lockCallback
        );
      } catch (err) {
        resolve({ unavailable: true, err });
        return;
      }

      Promise.resolve(reqPromise).then(
        () => { if (!granted) resolve(false); },
        (err) => { if (!granted) resolve({ unavailable: true, err }); }
      );
    });

    if (outcome && typeof outcome === 'object' && outcome.unavailable) {
      state.sseLocksUnavailable = true;
      return { mode: 'unlocked', slot: null };
    }
    if (outcome === true && granted) {
      if (state.sseActiveConnId !== connId || state.sseSuspended || !canRunBackground()) {
        if (releaseFn) releaseFn();
        return { mode: 'aborted', slot: null };
      }
      state.sseHeldSlot = slot;
      state.sseReleaseLock = releaseFn;
      return { mode: 'locked', slot };
    }
  }

  return { mode: 'busy', slot: null };
}

function applyIncomingStatus(data, { rerender = false, isBackground = true } = {}) {
  const hadStatus = state.status !== null;
  const prevRunning = state.status && state.status.mcp && state.status.mcp.running;
  const prevPaused = state.status && state.status.mcp && state.status.mcp.paused;

  if (!data?.config || !data.mcp) throw new Error('管理后台返回的状态不完整，请重新连接。');
  state.status = data;
  state.authRequired = false;
  hideAuthGate();
  syncGlobalChrome();

  const nowRunning = data && data.mcp && data.mcp.running;
  const nowPaused = data && data.mcp && data.mcp.paused;
  if (!hadStatus || !state.viewRenderedOnce) {
    renderCurrentView();
  } else if (rerender && !isBackground) {
    renderCurrentView();
  } else if (rerender || (state.route === 'overview' && (prevRunning !== nowRunning || prevPaused !== nowPaused))) {
    if (!hasActiveUserEdit($('viewRoot'))) renderCurrentView();
  }
  state.statusFailures = 0;
  state.lastError = null;
  state.nextRetryAt = 0;
  syncConnectionBanner();
  return hadStatus;
}

function clearSseReconnect() {
  if (state.sseReconnectTimer !== null) {
    clearTimeout(state.sseReconnectTimer);
    state.sseReconnectTimer = null;
  }
}

function abortCurrentSse() {
  state.sseGeneration += 1;
  state.sseActiveConnId = state.sseGeneration;
  clearSseReconnect();
  const prevReader = state.sseReader;
  state.sseReader = null;
  const prevAbort = state.sseAbort;
  state.sseAbort = null;
  state.sseConnected = false;
  state.sseConnecting = false;
  if (prevAbort) {
    try { prevAbort.abort(); } catch (_) { /* ignore */ }
  }
  cancelStreamSafely(prevReader);
  releaseSseLock();
}

function scheduleSseReconnect() {
  clearSseReconnect();
  if (state.sseSuspended || !canRunBackground()) return;
  if (!readStoredToken()) return;
  const delay = backoffDelayMs(SSE_RETRY_DELAYS_MS, Math.max(1, state.sseFailures));
  state.sseReconnectTimer = setTimeout(() => {
    state.sseReconnectTimer = null;
    if (state.sseSuspended || !canRunBackground()) return;
    connectEventStream();
  }, delay);
}

function suspendConnections() {
  state.sseSuspended = true;
  clearStatusTimer();
  abortCurrentSse();
  if (state.refreshAbort) {
    state.refreshGeneration += 1;
    const activeAbort = state.refreshAbort;
    state.refreshAbort = null;
    state.refreshInFlight = null;
    state.pendingRerenderOnRefresh = false;
    try { activeAbort.abort(); } catch (_) { /* ignore */ }
  }
}

async function resumeAndVerify(reason = 'resume') {
  if (document.hidden) return false;
  state.sseSuspended = false;
  clearStatusTimer();
  clearSseReconnect();

  const token = readStoredToken();
  if ((state.authRequired || !isAuthGateHidden()) && !token) {
    return false;
  }

  const forceSse = reason === 'online' || reason === 'offline' || reason === 'pageshow-persisted';
  if (forceSse && (state.sseConnected || state.sseConnecting)) {
    abortCurrentSse();
    state.sseSuspended = false;
  }

  const ok = await refresh({ rerender: !state.viewRenderedOnce || state.route === 'overview', source: 'recovery' });
  if (ok && canRunBackground() && !state.sseConnected && !state.sseConnecting && !state.sseSlotStandby) {
    connectEventStream();
  }
  return ok;
}

async function refresh({ rerender = true, source = 'manual', force = false } = {}) {
  if (force) {
    if (state.refreshAbort) {
      const oldAbort = state.refreshAbort;
      state.refreshAbort = null;
      try { oldAbort.abort(); } catch (_) { /* ignore */ }
    }
    state.refreshGeneration += 1;
    state.refreshInFlight = null;
    state.pendingRerenderOnRefresh = false;
  } else if (state.refreshInFlight) {
    if (rerender) state.pendingRerenderOnRefresh = true;
    return state.refreshInFlight;
  }

  clearStatusTimer();
  const gen = ++state.refreshGeneration;
  const controller = new AbortController();
  state.refreshAbort = controller;
  const isBackground = source === 'poll' || source === 'retry' || source === 'recovery' || source === 'post-timeout' || source === 'post-error' || source === 'sse';

  const reqPromise = (async () => {
    try {
      const data = await apiRequest('GET', '/api/status', undefined, undefined, { signal: controller.signal });
      if (gen !== state.refreshGeneration) return false;

      const shouldRerender = rerender || state.pendingRerenderOnRefresh;
      state.pendingRerenderOnRefresh = false;
      const hadStatus = applyIncomingStatus(data, { rerender: shouldRerender, isBackground });

      const shouldTrySse = !hadStatus
        || source === 'manual'
        || source === 'auth'
        || source === 'recovery'
        || (source === 'poll' && state.sseSlotStandby)
        || (source === 'retry' && state.sseReconnectTimer === null);
      if (shouldTrySse && canRunBackground() && !state.sseConnected && !state.sseConnecting) {
        connectEventStream();
      }
      return true;
    } catch (err) {
      if (gen !== state.refreshGeneration || (err && err.isAborted)) return false;
      if (err && err.status === 401) {
        handleAuthFailure(readStoredToken() ? '当前缓存的 Admin Token 无效或已重置，请重新输入。' : '');
        return false;
      }
      if (source === 'auth' && !isAuthGateHidden()) {
        state.authRequired = true;
        showAuthGate(`暂时无法验证，请重试。${err.message}`);
        return false;
      }

      state.statusFailures += 1;
      state.lastError = err;
      const delay = backoffDelayMs(STATUS_RETRY_DELAYS_MS, state.statusFailures);
      state.nextRetryAt = canRunBackground() ? Date.now() + delay : 0;

      if (!state.viewRenderedOnce) {
        state.status = null;
        renderBootError(err, delay);
      } else {
        syncConnectionBanner();
      }

      if (source === 'manual') {
        toast(`获取状态失败：${err.message}`, 'err');
      }
      return false;
    } finally {
      if (gen === state.refreshGeneration) {
        state.refreshInFlight = null;
        state.refreshAbort = null;
        if (canRunBackground()) {
          if (state.statusFailures > 0) {
            scheduleStatusPoll(backoffDelayMs(STATUS_RETRY_DELAYS_MS, state.statusFailures));
          } else if (!state.sseConnected) {
            scheduleStatusPoll(STATUS_POLL_INTERVAL_MS);
          }
        }
      }
    }
  })();

  state.refreshInFlight = reqPromise;
  return reqPromise;
}

async function controlMcp(action) {
  if (state.busy) return;
  state.busy = true;
  syncGlobalChrome();
  const labels = { start: '启动 MCP', stop: '停止 MCP', restart: '重启 MCP' };
  const label = labels[action] || action;
  try {
    const res = await apiRequest('POST', `/api/mcp/${action}`, {});
    if (res && res.status) state.status = res.status;
    toast(`${label}成功`, 'ok');
    syncGlobalChrome();
    renderCurrentView();
  } catch (err) {
    if (err && err.isTimeout) {
      toast(`${label}等待响应超时，服务端可能仍在执行；正在核验当前状态…`, 'warn');
      await refresh({ rerender: false, source: 'post-timeout' });
    } else {
      toast(`${label}失败：${err.message}`, 'err');
      await refresh({ rerender: false, source: 'post-error' });
    }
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
    if (state.route === 'overview' && !hasActiveUserEdit($('viewRoot'))) renderCurrentView();
  } catch (err) {
    if (err && err.isTimeout) {
      toast(`${paused ? '恢复' : '暂停'} MCP 等待响应超时，服务端可能仍在执行；正在核验当前状态…`, 'warn');
      await refresh({ rerender: false, source: 'post-timeout' });
    } else {
      toast(err.message, 'err');
    }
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
    if (err && err.isTimeout) {
      toast('紧急熔断等待响应超时，服务端可能仍在执行；正在核验当前状态…', 'warn');
      await refresh({ rerender: false, source: 'post-timeout' });
    } else {
      toast(err.message, 'err');
    }
  } finally {
    state.busy = false;
    syncGlobalChrome();
  }
}

async function connectEventStream({ force = false } = {}) {
  if (!canRunBackground()) return;
  if (!force && (state.sseConnected || state.sseConnecting)) return;
  const token = readStoredToken();
  if (!token) return;

  abortCurrentSse();
  state.sseSuspended = false;

  const connId = ++state.sseGeneration;
  state.sseActiveConnId = connId;
  state.sseConnecting = true;
  state.sseConnected = false;
  state.sseSlotStandby = false;

  const controller = new AbortController();
  state.sseAbort = controller;

  let reader = null;
  let slotBusy = false;
  // Each read owns its cancellation listener. Racing every chunk against one
  // permanent promise would retain a callback for the lifetime of the stream.
  async function withWatchdog(promise) {
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), SSE_IDLE_TIMEOUT_MS);
    let onAbort;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([promise, cancelled]); }
    finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  try {
    const slotResult = await acquireSseSlot(connId);
    if (slotResult.mode === 'aborted' || state.sseActiveConnId !== connId || controller.signal.aborted) {
      return;
    }
    if (slotResult.mode === 'busy') {
      slotBusy = true;
      state.sseSlotStandby = true;
      return;
    }

    const fetchPromise = fetch('/api/events', {
      method: 'GET',
      headers: { 'x-localmcp-admin': token, Accept: 'text/event-stream' },
      credentials: 'same-origin',
      signal: controller.signal,
    });
    fetchPromise.then((lateRes) => {
      if (state.sseActiveConnId !== connId || controller.signal.aborted) {
        cancelStreamSafely(lateRes && lateRes.body);
      }
    }, () => {});
    const res = await withWatchdog(fetchPromise);

    if (state.sseActiveConnId !== connId || controller.signal.aborted) {
      cancelStreamSafely(res && res.body);
      return;
    }

    if (res && res.status === 401) {
      handleAuthFailure(readStoredToken() ? '当前缓存的 Admin Token 无效或已重置，请重新输入。' : '');
      return;
    }

    if (!res || !res.ok || !res.body || typeof res.body.getReader !== 'function') {
      throw new Error(`SSE 连接失败 (HTTP ${res ? res.status : 'unknown'})`);
    }

    state.sseConnecting = false;
    state.sseConnected = true;
    state.sseSlotStandby = false;
    clearStatusTimer();

    reader = res.body.getReader();
    state.sseReader = reader;
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let curEvent = 'message';
    let curData = [];
    let receivedChunk = false;

    const dispatch = (evtName, raw) => {
      if (state.sseActiveConnId !== connId || controller.signal.aborted) return;
      if (!raw) return;
      let parsed;
      try { parsed = JSON.parse(raw); } catch (_) { return; }
      if (evtName === 'status') {
        applyIncomingStatus(parsed, { rerender: false, isBackground: true });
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

    while (state.sseActiveConnId === connId && !controller.signal.aborted) {
      const result = await withWatchdog(reader.read());
      if (state.sseActiveConnId !== connId || controller.signal.aborted) break;
      if (!result || result.done) break;
      const value = result.value;
      if (value && value.byteLength > 0) {
        if (!receivedChunk) {
          receivedChunk = true;
          state.sseFailures = 0;
        }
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
    }
  } catch (_) {
    /* handled in finally with backoff reconnect */
  } finally {
    controller.abort();
    cancelStreamSafely(reader);
    if (state.sseActiveConnId === connId) {
      state.sseConnecting = false;
      state.sseConnected = false;
      state.sseAbort = null;
      state.sseReader = null;
      releaseSseLock();
      if (!state.sseSuspended && canRunBackground() && readStoredToken()) {
        if (!slotBusy) {
          state.sseFailures += 1;
          scheduleSseReconnect();
        }
        if (!state.refreshInFlight && state.pollTimer === null) {
          scheduleStatusPoll(STATUS_POLL_INTERVAL_MS);
        }
      }
    }
  }
}

function bindEvents() {
  const viewRoot = $('viewRoot');
  if (viewRoot) {
    const markViewDirty = (e) => {
      const target = e && e.target;
      if (!target || target.readOnly || target.disabled) return;
      const tag = (target.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
        state.viewDirty = true;
      }
    };
    viewRoot.addEventListener('input', markViewDirty);
    viewRoot.addEventListener('change', markViewDirty);
  }

  window.addEventListener('hashchange', () => {
    readStoredToken();
    const parsed = parseRouteFromHash();
    const sameRoute = parsed.route === state.route && JSON.stringify(parsed.params) === JSON.stringify(state.routeParams);
    if (!sameRoute) {
      state.route = parsed.route;
      state.routeParams = parsed.params;
      syncRouteHeader();
      if (state.status) {
        renderCurrentView();
      } else if (canRunBackground() && !state.refreshInFlight) {
        refresh({ rerender: true, source: 'route' });
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      suspendConnections();
    } else {
      resumeAndVerify('visibility');
    }
  });

  window.addEventListener('pagehide', () => {
    suspendConnections();
  });

  // Localhost remains reachable without Internet connectivity.
  window.addEventListener('offline', () => resumeAndVerify('offline'));
  window.addEventListener('online', () => resumeAndVerify('online'));

  window.addEventListener('pageshow', (e) => {
    if (!state.bootFinished) return;
    resumeAndVerify(e && e.persisted ? 'pageshow-persisted' : 'pageshow');
  });

  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  const btnConnRetry = $('btnConnRetry');
  if (btnConnRetry) {
    btnConnRetry.addEventListener('click', () => resumeAndVerify('manual-banner'));
  }

  $('btnRefresh').addEventListener('click', () => refresh({ rerender: true, source: 'manual' }));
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
    abortCurrentSse();
    state.sseSuspended = false;
    state.authRequired = false;
    state.statusFailures = 0;
    state.sseFailures = 0;
    const ok = await refresh({ rerender: true, source: 'auth', force: true });
    if (ok) {
      $('authTokenInput').value = '';
      toast('验证成功，已进入 LocalMCP 管理后台', 'ok');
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
  syncRouteHeader();
  bindEvents();

  if (document.hidden) {
    state.bootFinished = true;
    return;
  }

  await refresh({ rerender: true, source: 'boot' });
  state.bootFinished = true;
}

boot();
