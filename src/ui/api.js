// LocalMCP Admin UI — API client, safe DOM/SVG builders, toggle component, token storage, and formatters.

const TOKEN_STORAGE_KEY = 'localmcp.admin.token';
const SVG_NS = 'http://www.w3.org/2000/svg';

const ICON_PATHS = {
  home: [
    ['path', { d: 'M3 10.5 12 3l9 7.5' }],
    ['path', { d: 'M5 9.5V20h14V9.5' }],
  ],
  globe: [
    ['circle', { cx: '12', cy: '12', r: '9' }],
    ['path', { d: 'M3.6 9h16.8M3.6 15h16.8' }],
    ['path', { d: 'M12 3a14 14 0 0 0 0 18 14 14 0 0 0 0-18' }],
  ],
  folder: [
    ['path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z' }],
  ],
  shield: [
    ['path', { d: 'M12 3 4 6v6c0 5 3.4 8.4 8 9 4.6-.6 8-4 8-9V6l-8-3Z' }],
  ],
  key: [
    ['circle', { cx: '8', cy: '15', r: '4' }],
    ['path', { d: 'm10.85 12.15 7.65-7.65M16 7l2.5 2.5M18.5 4.5 21 7' }],
  ],
  list: [
    ['path', { d: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01' }],
  ],
  sliders: [
    ['path', { d: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M2 14h4M10 8h4M18 16h4' }],
  ],
  chevron: [
    ['path', { d: 'M6 9l6 6 6-6' }],
  ],
  copy: [
    ['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }],
    ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
  ],
  plus: [
    ['path', { d: 'M12 5v14M5 12h14' }],
  ],
  refresh: [
    ['path', { d: 'M21 12a9 9 0 1 1-2.64-6.36' }],
    ['path', { d: 'M21 3v6h-6' }],
  ],
};

export function createIcon(name) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const shapes = ICON_PATHS[name] || [];
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.appendChild(node);
  }
  return svg;
}

export function readStoredToken() {
  try {
    const hash = location.hash || '';
    const m = /(?:^|[#&])token=([^&]+)/.exec(hash);
    if (m && m[1]) {
      const token = decodeURIComponent(m[1]).trim();
      if (token) {
        localStorage.setItem(TOKEN_STORAGE_KEY, token);
        const routeMatch = /#(\/[a-z0-9_-]+)/i.exec(hash);
        const cleanHash = routeMatch ? `#${routeMatch[1]}` : '#/overview';
        history.replaceState(null, '', `${location.pathname}${cleanHash}`);
        return token;
      }
    }
    return (localStorage.getItem(TOKEN_STORAGE_KEY) || '').trim();
  } catch (_) {
    return '';
  }
}

export function saveStoredToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch (_) { /* ignore */ }
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 8000;

export const LONG_REQUEST_TIMEOUTS = Object.freeze({
  '/api/mcp/start': 60000,
  '/api/mcp/restart': 60000,
  '/api/mcp/stop': 30000,
  '/api/mcp/kill-switch': 20000,
  '/api/mcp/pause': 15000,
  '/api/mcp/resume': 15000,
  '/api/tunnel/reconnect': 30000,
  '/api/kernel/test': 45000,
  '/api/kernel/refresh': 45000,
  '/api/slots/refresh': 45000,
  '/api/slots/reload': 30000,
  '/api/publishing/probe': 30000,
  '/api/diagnostics': 30000,
  '/api/tailscale': 15000,
  '/api/config/import': 20000,
  '/api/config/reset': 20000,
  '/api/dsh/detect': 15000,
  '/api/audit/output': 15000,
});

export function resolveRequestTimeoutMs(method, pathname, explicitTimeoutMs) {
  if (Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return Math.trunc(explicitTimeoutMs);
  }
  const rawPath = String(pathname || '').split('?')[0];
  const cleanPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;
  if (Object.prototype.hasOwnProperty.call(LONG_REQUEST_TIMEOUTS, cleanPath)) {
    return LONG_REQUEST_TIMEOUTS[cleanPath];
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

function createTimeoutError(method, pathname, timeoutMs) {
  const upperMethod = String(method || 'GET').toUpperCase();
  const isMutating = upperMethod !== 'GET' && upperMethod !== 'HEAD';
  const sec = Math.max(1, Math.round(timeoutMs / 1000));
  const message = isMutating
    ? `等待响应超时（${sec}s），服务端可能仍在执行；请先刷新确认状态，避免重复操作`
    : `请求超时（${sec}s），请检查后台状态后重试`;
  const err = new Error(message);
  err.code = 'REQUEST_TIMEOUT';
  err.isTimeout = true;
  err.timeoutMs = timeoutMs;
  err.method = upperMethod;
  err.pathname = pathname;
  err.isMutating = isMutating;
  return err;
}

function createAbortError() {
  const err = new Error('请求已取消');
  err.code = 'REQUEST_ABORTED';
  err.name = 'AbortError';
  err.isAborted = true;
  return err;
}

export async function apiRequest(method, pathname, body, tokenOverride, options = {}) {
  const token = tokenOverride !== undefined ? tokenOverride : readStoredToken();
  const headers = { 'x-localmcp-admin': token };
  if (body !== undefined) headers['content-type'] = 'application/json';

  const timeoutMs = resolveRequestTimeoutMs(method, pathname, options && options.timeoutMs);
  const externalSignal = (options && options.signal) || null;
  if (externalSignal && externalSignal.aborted) {
    throw createAbortError();
  }

  const controller = new AbortController();
  let activeResponse = null;

  const cancelActiveBody = () => {
    const res = activeResponse;
    if (res && res.body && typeof res.body.cancel === 'function') {
      try { res.body.cancel().catch(() => {}); } catch (_) { /* ignore */ }
    }
  };

  // Settle even if a stalled fetch or response body ignores abort().
  let rejectRequest;
  const cancelled = new Promise((_, reject) => { rejectRequest = reject; });
  function cancel(reason) {
    if (controller.signal.aborted) return;
    rejectRequest(reason);
    controller.abort(reason);
    cancelActiveBody();
  }
  const onExternalAbort = () => cancel(createAbortError());
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => cancel(createTimeoutError(method, pathname, timeoutMs)), timeoutMs);

  const runFetchAndRead = async () => {
    const res = await fetch(pathname, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      signal: controller.signal,
    });
    activeResponse = res;
    if (controller.signal.aborted) {
      cancelActiveBody();
      throw controller.signal.reason;
    }
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch (_) { /* non-JSON */ }
    if (!res.ok || !json || json.ok === false) {
      const code = (json && json.error && json.error.code) || `HTTP_${res.status}`;
      const message = (json && json.error && json.error.message) || `请求失败 (HTTP ${res.status})`;
      const err = new Error(message);
      err.code = code;
      err.status = res.status;
      throw err;
    }
    return json.data;
  };

  try {
    return await Promise.race([runFetchAndRead(), cancelled]);
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/**
 * Safe DOM element builder. Never uses innerHTML; strings are always inserted as text nodes.
 */
export function el(tag, props = null, ...children) {
  const node = document.createElement(tag);
  if (props && typeof props === 'object') {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') node.className = String(v);
      else if (k === 'text') node.textContent = String(v);
      else if (k === 'value') {
        const strVal = String(v);
        node.value = strVal;
        const lowerTag = tag.toLowerCase();
        if (lowerTag === 'input' || lowerTag === 'textarea') node.defaultValue = strVal;
      } else if (k === 'checked') {
        const boolVal = Boolean(v);
        node.checked = boolVal;
        if (tag.toLowerCase() === 'input') node.defaultChecked = boolVal;
      }
      else if (k === 'disabled') node.disabled = Boolean(v);
      else if (k === 'hidden') node.hidden = Boolean(v);
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else if (child instanceof Node) {
      node.appendChild(child);
    }
  }
  return node;
}

/**
 * Renders a sleek pill toggle switch returning { wrapper, input }.
 */
export function createToggle({ id, checked = false, label = '', onChange } = {}) {
  const input = el('input', {
    id,
    type: 'checkbox',
    checked,
    'aria-label': label || undefined,
    onChange,
  });
  const wrapper = el('span', { className: 'toggle', title: label || undefined },
    input,
    el('span', { className: 'toggle-track', 'aria-hidden': 'true' })
  );
  return { wrapper, input };
}

export function createSettingRow({ id, title, desc, badge = null, checked = false, onChange }) {
  const toggle = createToggle({ id, checked, onChange });
  const row = el('label', { className: 'setting-row' },
    el('div', { className: 'setting-meta' },
      badge
        ? el('div', { className: 'title-row' }, el('span', { className: 'setting-title', text: title }), badge)
        : el('div', { className: 'setting-title', text: title }),
      desc ? el('div', { className: 'setting-desc', text: desc }) : null
    ),
    toggle.wrapper
  );
  return { row, input: toggle.input };
}

const EFFECT_BADGE_MAP = {
  instant: { cls: 'pill ok', text: '立即生效' },
  runtime: { cls: 'pill warn', text: '仅本次运行有效 · 重启管理后台后恢复' },
  'restart-mcp': { cls: 'pill info', text: '修改后需重启 MCP' },
  'restart-panel': { cls: 'pill', text: '修改后需重启管理后台' },
  helper: { cls: 'pill', text: '参考工具 · 非系统配置' },
};

export function createEffectBadge(kind, customText) {
  const def = EFFECT_BADGE_MAP[kind] || { cls: 'pill', text: customText || '' };
  return el('span', { className: def.cls, text: customText || def.text });
}

/**
 * Minimalist thin-line rotating chevron button for expanding/collapsing drawers & slot details.
 */
export function createChevronButton({ expanded = false, label = '展开或收起详情', onClick = null } = {}) {
  const icon = createIcon('chevron');
  icon.classList.add('chevron-svg');
  const btn = el('button', {
    className: `chevron-btn${expanded ? ' is-open' : ''}`,
    type: 'button',
    title: label,
    'aria-label': label,
    'aria-expanded': expanded ? 'true' : 'false',
    onClick: onClick || undefined,
  }, icon);
  return btn;
}

const PENDING_FIELD_LABELS = {
  'panel.host': '管理后台监听地址',
  'panel.port': '管理后台监听端口',
  'mcp.host': 'MCP 监听地址',
  'mcp.port': 'MCP 监听端口',
  'mcp.authEnabled': 'MCP 访问认证开关',
  'mcp.maxBodyBytes': '最大请求体上限',
  'mcp.maxSessions': '最大并发连接数',
  'kernel.type': 'MCP 内核类型',
  'kernel.http': '外部 HTTP MCP 上游配置',
  'kernel.stdio': '外部 Stdio MCP 上游配置',
  'kernel.gateway.serverName': '自定义 MCP 服务名称',
  'publishing.provider': '公网发布方式',
  'publishing.publicBaseUrl': '公网访问基地址',
  'publishing.forcePublicOrigin': 'OAuth 强制使用公网 Origin',
  'publishing.cloudflared': 'Cloudflare 隧道设置',
  'publishing.ssh': 'SSH 隧道设置',
  'publishing.tailscale': 'Tailscale Funnel 设置',
};

export function pendingFieldLabel(field) {
  return PENDING_FIELD_LABELS[field] || field;
}

/**
 * Tracks unsaved changes on a group of form inputs, toggling button state & status text.
 */
export function bindDirtyForm({ controls = [], getSnapshot, buttons = [], hintEl = null, cleanText = '', dirtyText = '有未保存的更改' }) {
  const initial = JSON.stringify(getSnapshot());
  const sync = () => {
    const dirty = JSON.stringify(getSnapshot()) !== initial;
    for (const btn of buttons) {
      if (btn) btn.disabled = !dirty;
    }
    if (hintEl) {
      hintEl.textContent = dirty ? dirtyText : cleanText;
      hintEl.classList.toggle('dirty-hint', dirty);
    }
    return dirty;
  };
  for (const node of controls) {
    if (!node) continue;
    node.addEventListener('input', sync);
    node.addEventListener('change', sync);
  }
  sync();
  return { sync };
}

export function maskSecret(token) {
  const s = String(token || '');
  if (!s) return '—';
  if (s.length <= 12) return '••••••••';
  return `${s.slice(0, 6)}••••••••••••${s.slice(-4)}`;
}

export async function copyText(text, toastFn, label = '已复制到剪贴板') {
  const val = String(text || '');
  if (!val) {
    if (toastFn) toastFn('没有可复制的内容', 'warn');
    return false;
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(val);
    } else {
      const ta = document.createElement('textarea');
      ta.value = val;
      ta.className = 'sr-copy';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (toastFn) toastFn(label, 'ok');
    return true;
  } catch (err) {
    if (toastFn) toastFn(`复制失败：${err.message}`, 'err');
    return false;
  }
}

export function downloadTextFile(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function formatTime(ts) {
  if (!ts) return '—';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch (_) {
    return String(ts);
  }
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分 ${sec % 60} 秒`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时 ${min % 60} 分`;
  const day = Math.floor(hr / 24);
  return `${day} 天 ${hr % 24} 小时`;
}

export function modeLabel(mode) {
  if (mode === 'full') return '完整模式（含 Shell）';
  if (mode === 'write') return '可写模式';
  return '只读模式';
}

export function providerLabel(provider) {
  const map = {
    external: '外部 FRP / 反向代理',
    tailscale: 'Tailscale Funnel（.ts.net）',
    auto: 'Cloudflare Quick（失败回退 SSH）',
    quick: 'Cloudflare Quick Tunnel',
    named: 'Cloudflare Named Tunnel',
    ssh: 'localhost.run SSH',
    none: '仅本机访问',
  };
  return map[provider] || provider || '未配置';
}

export function formatRemaining(expiresAt) {
  if (!expiresAt) return '';
  const ms = Math.max(0, Number(expiresAt) - Date.now());
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec ? `${min} 分 ${remSec} 秒` : `${min} 分钟`;
  const hr = Math.floor(min / 60);
  return `${hr} 小时 ${min % 60} 分`;
}

/**
 * Renders a unified diff string safely with per-line color highlighting (zero innerHTML).
 */
export function renderDiffBlock(diffText) {
  const box = el('div', { className: 'diff-box' });
  const lines = String(diffText || '').split(/\r?\n/);
  for (const line of lines) {
    let cls = 'diff-line';
    if (line.startsWith('+++') || line.startsWith('---')) cls += ' diff-meta';
    else if (line.startsWith('@@')) cls += ' diff-hunk';
    else if (line.startsWith('+')) cls += ' diff-add';
    else if (line.startsWith('-')) cls += ' diff-del';
    box.appendChild(el('div', { className: cls, text: line || ' ' }));
  }
  return box;
}

/**
 * Reusable local Folder Picker modal backed by GET /api/fs/dirs.
 */
export function openLocalFolderPicker(ctx, { initialPath = '', onSelect } = {}) {
  const dlg = document.getElementById('folderPickerDialog');
  const body = document.getElementById('dirPickerBody');
  const btnClose = document.getElementById('btnDirClose');
  const btnCancel = document.getElementById('btnDirCancel');
  const btnSelect = document.getElementById('btnDirSelect');
  if (!dlg || !body) return;

  let currentPath = initialPath || (ctx.status && ctx.status.workspaceRoot) || '';
  let currentWarning = null;
  let closed = false;
  let loadSeq = 0;

  const cleanup = () => {
    closed = true;
    loadSeq += 1;
    btnClose.onclick = null;
    btnCancel.onclick = null;
    btnSelect.onclick = null;
    if (dlg.open) dlg.close();
  };

  async function loadDir(targetPath) {
    const seq = ++loadSeq;
    body.replaceChildren(el('div', { className: 'empty-state', text: '正在读取目录…' }));
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : '';
      const data = await ctx.api('GET', `/api/fs/dirs${qs}`);
      if (closed || seq !== loadSeq) return;
      currentPath = data.current;
      currentWarning = data.sensitiveWarning || null;

      const pathInput = el('input', {
        type: 'text',
        className: 'mono',
        value: data.current,
        onKeydown: (e) => { if (e.key === 'Enter') loadDir(pathInput.value.trim()); },
      });

      const toolbar = el('div', { className: 'dir-toolbar' },
        el('button', {
          className: 'btn sm',
          type: 'button',
          disabled: !data.parent,
          text: '上级目录',
          onClick: () => data.parent && loadDir(data.parent),
        }),
        data.home
          ? el('button', { className: 'btn sm', type: 'button', text: '主目录', onClick: () => loadDir(data.home) })
          : null,
        ...(data.drives || []).map((drv) => el('button', {
          className: 'btn sm mono',
          type: 'button',
          text: drv,
          onClick: () => loadDir(drv),
        }))
      );

      const pathBar = el('div', { className: 'field' },
        el('div', { className: 'input-group' },
          pathInput,
          el('button', { className: 'btn sm', type: 'button', text: '跳转', onClick: () => loadDir(pathInput.value.trim()) })
        )
      );

      const warnBanner = data.sensitiveWarning
        ? el('div', { className: 'banner warn banner-inline' },
            el('div', { className: 'banner-body' },
              el('strong', { text: '范围提醒：' }),
              el('span', { text: data.sensitiveWarning })
            ))
        : null;

      const list = el('div', { className: 'dir-list' },
        data.entries && data.entries.length
          ? data.entries.map((entry) => el('div', {
              className: 'dir-item',
              onClick: () => loadDir(entry.path),
            },
              el('span', { className: 'dir-item-main' },
                el('span', { className: 'nav-icon', 'aria-hidden': 'true' }, createIcon('folder')),
                el('span', { className: 'dir-item-name', text: entry.name })
              ),
              entry.isGitRepo ? el('span', { className: 'pill ok', text: 'Git' }) : null
            ))
          : el('div', { className: 'empty-state', text: '此目录下没有子文件夹，可直接点击下方「设为当前工作区」。' })
      );

      body.replaceChildren(toolbar, pathBar, ...(warnBanner ? [warnBanner] : []), list);
    } catch (err) {
      if (closed || seq !== loadSeq) return;
      body.replaceChildren(
        el('div', { className: 'banner danger banner-inline' },
          el('div', { className: 'banner-body' }, el('span', { text: err.message }))),
        el('button', { className: 'btn sm', type: 'button', text: '返回当前工作区', onClick: () => loadDir('') })
      );
    }
  }

  btnClose.onclick = cleanup;
  btnCancel.onclick = cleanup;
  btnSelect.onclick = async () => {
    if (!currentPath) return;
    if (currentWarning) {
      const ok = await ctx.confirm('确认选择敏感/宽泛根目录？', `${currentWarning}\n\n目录：${currentPath}`);
      if (!ok) return;
    }
    const chosen = currentPath;
    cleanup();
    if (typeof onSelect === 'function') onSelect(chosen);
  };

  dlg.showModal();
  loadDir(currentPath);
}
