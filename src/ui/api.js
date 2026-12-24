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

export async function apiRequest(method, pathname, body, tokenOverride) {
  const token = tokenOverride !== undefined ? tokenOverride : readStoredToken();
  const headers = { 'x-localmcp-admin': token };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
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
      else if (k === 'value') node.value = String(v);
      else if (k === 'checked') node.checked = Boolean(v);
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
export function createToggle({ id, checked = false, onChange } = {}) {
  const input = el('input', { id, type: 'checkbox', checked, onChange });
  const wrapper = el('span', { className: 'toggle' },
    input,
    el('span', { className: 'toggle-track', 'aria-hidden': 'true' })
  );
  return { wrapper, input };
}

export function createSettingRow({ id, title, desc, checked = false, onChange }) {
  const toggle = createToggle({ id, checked, onChange });
  const row = el('label', { className: 'setting-row' },
    el('div', { className: 'setting-meta' },
      el('div', { className: 'setting-title', text: title }),
      desc ? el('div', { className: 'setting-desc', text: desc }) : null
    ),
    toggle.wrapper
  );
  return { row, input: toggle.input };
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
    auto: 'Cloudflare Quick（失败回退 SSH）',
    quick: 'Cloudflare Quick Tunnel',
    named: 'Cloudflare Named Tunnel',
    ssh: 'localhost.run SSH',
    none: '仅本机访问',
  };
  return map[provider] || provider || '未配置';
}
