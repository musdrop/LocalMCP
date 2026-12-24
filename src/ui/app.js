// LocalMCP Admin Dashboard main application shell, router, icons, theme, and MCP lifecycle controls.

import { apiRequest, readStoredToken, saveStoredToken, el, createIcon } from './api.js';
import { renderOverviewView } from './views/overview.js';
import { renderNetworkView } from './views/network.js';
import { renderWorkspaceView } from './views/workspace.js';
import { renderSecurityView } from './views/security.js';
import { renderOAuthView } from './views/oauth.js';
import { renderLogsView } from './views/logs.js';
import { renderSettingsView } from './views/settings.js';

const ROUTES = {
  overview: { title: '总览', subtitle: 'MCP 运行状态、接入地址与关键指标', render: renderOverviewView },
  network: { title: '网络与公网发布', subtitle: '本地监听端口、外部 FRP / 反向代理与连通性检测', render: renderNetworkView },
  workspace: { title: '工作区与工具', subtitle: '目录热切换、权限模式与单工具细粒度控制', render: renderWorkspaceView },
  security: { title: '安全与防护', subtitle: '路径沙箱、敏感过滤、认证策略与命令保护', render: renderSecurityView },
  oauth: { title: 'OAuth 与凭证', subtitle: '已授权客户端管理、Owner Token 与管理令牌', render: renderOAuthView },
  logs: { title: '日志与审计', subtitle: '工具调用审计检索与服务运行日志', render: renderLogsView },
  settings: { title: '系统与配置', subtitle: '环境自检与本地 config.json 导入导出', render: renderSettingsView },
};

const $ = (id) => document.getElementById(id);

const state = {
  route: 'overview',
  status: null,
  busy: false,
  pollTimer: null,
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
  const pill = $('globalMcpPill');
  const dot = $('miniStatusDot');
  const miniText = $('miniStatusText');
  const miniSub = $('miniStatusSub');

  if (running) {
    pill.className = 'pill ok';
    pill.textContent = `运行中 :${mcp.port}`;
    dot.className = 'status-dot running';
    miniText.textContent = 'MCP 运行中';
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
  $('btnGlobalRestart').hidden = !running;
  $('btnGlobalStop').hidden = !running;
  $('btnGlobalStart').disabled = state.busy;
  $('btnGlobalRestart').disabled = state.busy;
  $('btnGlobalStop').disabled = state.busy;

  const pendingMcp = st.pendingMcpRestart || [];
  const pendingBanner = $('pendingBanner');
  if (running && pendingMcp.length > 0) {
    $('pendingBannerTitle').textContent = `有 ${pendingMcp.length} 项配置更改尚未生效`;
    $('pendingBannerText').textContent = `字段：${pendingMcp.join(', ')}`;
    pendingBanner.hidden = false;
  } else {
    pendingBanner.hidden = true;
  }

  const pendingPanel = st.pendingPanelRestart || [];
  $('panelRestartBanner').hidden = pendingPanel.length === 0;
}

function parseRouteFromHash() {
  const hash = location.hash || '';
  const m = /#\/([a-z0-9_-]+)/i.exec(hash);
  const candidate = m ? m[1].toLowerCase() : 'overview';
  return ROUTES[candidate] ? candidate : 'overview';
}

function navigate(routeName) {
  const target = ROUTES[routeName] ? routeName : 'overview';
  if (location.hash !== `#/${target}`) {
    location.hash = `#/${target}`;
  } else {
    state.route = target;
    renderCurrentView();
  }
  $('sidebar').classList.remove('open');
}

function renderCurrentView() {
  const def = ROUTES[state.route] || ROUTES.overview;
  $('pageTitle').textContent = def.title;
  $('pageSubtitle').textContent = def.subtitle;

  document.querySelectorAll('#mainNav .nav-item').forEach((a) => {
    a.classList.toggle('active', a.dataset.route === state.route);
  });

  if (!state.status) return;
  const ctx = {
    status: state.status,
    api: (method, pathname, body) => apiRequest(method, pathname, body),
    toast,
    confirm: confirmDialog,
    refresh,
    navigate,
    controlMcp,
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

function bindEvents() {
  window.addEventListener('hashchange', () => {
    readStoredToken();
    const next = parseRouteFromHash();
    if (next !== state.route) {
      state.route = next;
      renderCurrentView();
    }
  });

  $('btnTheme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme');
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  $('btnRefresh').addEventListener('click', () => refresh({ rerender: true }));
  $('btnGlobalStart').addEventListener('click', () => controlMcp('start'));
  $('btnGlobalRestart').addEventListener('click', () => controlMcp('restart'));
  $('btnGlobalStop').addEventListener('click', () => controlMcp('stop'));
  $('btnApplyRestart').addEventListener('click', () => controlMcp('restart'));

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
  state.route = parseRouteFromHash();
  bindEvents();
  await refresh({ rerender: true });

  state.pollTimer = setInterval(async () => {
    if (document.hidden || !$('authGate').hidden || state.busy) return;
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
  }, 6000);
}

boot();
