// DeepSeek Harness Client UI plugin: Gemini Web Native For DSH (v0.3.0).
// Zero-build ESM browser module using React from DSH's browser module table and official --dsw-alias-* theme tokens.

window.__ModuleLoader__.load({
  id: 'localmcp-dsh-session-bridge',
  factory(require) {
    const React = require('react');
    const { useState, useEffect, useCallback, useRef, cloneElement } = React;
    const h = React.createElement;

    let OfficialTooltip = null;
    let ReactDOM = null;
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
      if (primitives && typeof primitives.Tooltip === 'function') {
        OfficialTooltip = primitives.Tooltip;
      }
    } catch (_) {
      OfficialTooltip = null;
    }
    try {
      ReactDOM = require('react-dom');
    } catch (_) {
      ReactDOM = null;
    }

    function FallbackTooltip({ label, delayMs = 500, children }) {
      const [pos, setPos] = useState(null);
      const anchorRef = useRef(null);
      const bubbleRef = useRef(null);
      const timerRef = useRef(null);

      const cancel = useCallback(() => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      }, []);

      const hide = useCallback(() => {
        cancel();
        setPos(null);
      }, [cancel]);

      useEffect(() => cancel, [cancel]);

      useEffect(() => {
        if (!pos || !bubbleRef.current) return;
        const el = bubbleRef.current;
        const rect = el.getBoundingClientRect();
        const margin = 12;
        const halfW = rect.width / 2;
        const clampedLeft = Math.max(margin + halfW, Math.min(window.innerWidth - margin - halfW, pos.left));
        el.style.left = `${clampedLeft}px`;
        el.style.top = `${pos.top}px`;
        el.style.visibility = 'visible';
      }, [pos, label]);

      const show = useCallback(() => {
        if (!anchorRef.current) return;
        const r = anchorRef.current.getBoundingClientRect();
        setPos({ left: r.left + r.width / 2, top: r.bottom + 8 });
      }, []);

      const trigger = cloneElement(children, {
        ref: (node) => {
          anchorRef.current = node;
          const origRef = children.props && children.props.ref;
          if (typeof origRef === 'function') origRef(node);
          else if (origRef && typeof origRef === 'object') origRef.current = node;
        },
        onPointerEnter: (e) => {
          if (children.props && children.props.onPointerEnter) children.props.onPointerEnter(e);
          if (e && e.pointerType === 'touch') return;
          cancel();
          if (delayMs <= 0) show();
          else timerRef.current = setTimeout(() => { timerRef.current = null; show(); }, delayMs);
        },
        onPointerLeave: (e) => {
          if (children.props && children.props.onPointerLeave) children.props.onPointerLeave(e);
          hide();
        },
        onClick: (e) => {
          if (children.props && children.props.onClick) children.props.onClick(e);
          hide();
        },
        onBlur: (e) => {
          if (children.props && children.props.onBlur) children.props.onBlur(e);
          hide();
        },
      });

      const bubble = pos && label
        ? h('span', {
            ref: bubbleRef,
            className: 'lmcp-tooltip-bubble',
            role: 'tooltip',
            style: { left: `${pos.left}px`, top: `${pos.top}px`, visibility: 'hidden' },
          }, label)
        : null;

      const portalNode = bubble && ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body
        ? ReactDOM.createPortal(bubble, document.body)
        : bubble;

      return h(React.Fragment, null, trigger, portalNode);
    }

    function DshTooltip({ label, delayMs = 500, side = 'bottom', portal = true, children }) {
      if (OfficialTooltip) {
        return h(OfficialTooltip, { label, side, delayMs, portal }, children);
      }
      return h(FallbackTooltip, { label, delayMs }, children);
    }

    const PACKAGE_NAME = 'localmcp-dsh-session-bridge';
    const REMOTE_SERVICE_NAME = 'localmcpBridge';
    const STYLE_EL_ID = 'localmcp-bridge-dock-css';
    const DOCK_VIS_STORAGE_KEY = 'localmcp-bridge:dock-open-by-session:v1';
    const MAX_STORED_SESSIONS = 200;

    const dockVisListeners = new Set();
    const dockExpandOnOpen = new Set();
    function readDockVisMap() {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return {};
        const raw = window.localStorage.getItem(DOCK_VIS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      } catch (_) {
        return {};
      }
    }
    function writeDockVisMap(map) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return;
        const entries = Object.entries(map);
        const trimmed = entries.length > MAX_STORED_SESSIONS
          ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_SESSIONS))
          : map;
        window.localStorage.setItem(DOCK_VIS_STORAGE_KEY, JSON.stringify(trimmed));
      } catch (_) { /* ignore quota / private mode */ }
    }
    function getDockOpen(sessionId) {
      if (!sessionId) return false;
      const map = readDockVisMap();
      return map[sessionId] === true;
    }
    function setDockOpen(sessionId, open, opts = null) {
      if (!sessionId) return;
      const map = readDockVisMap();
      delete map[sessionId];
      if (open) {
        map[sessionId] = true;
        if (opts && opts.expand) dockExpandOnOpen.add(sessionId);
      } else {
        dockExpandOnOpen.delete(sessionId);
      }
      writeDockVisMap(map);
      for (const fn of dockVisListeners) {
        try { fn(sessionId, Boolean(open), Boolean(opts && opts.expand)); } catch (_) {}
      }
    }
    function consumeDockExpandOnOpen(sessionId) {
      if (!sessionId || !dockExpandOnOpen.has(sessionId)) return false;
      dockExpandOnOpen.delete(sessionId);
      return true;
    }
    function useDockOpen(sessionId) {
      const [open, setOpen] = useState(() => getDockOpen(sessionId));
      useEffect(() => {
        setOpen(getDockOpen(sessionId));
        const onChange = (changedId, nextVal) => {
          if (!changedId || changedId === sessionId) {
            setOpen(changedId === sessionId ? Boolean(nextVal) : getDockOpen(sessionId));
          }
        };
        const onStorage = (e) => {
          if (e && e.key === DOCK_VIS_STORAGE_KEY) {
            setOpen(getDockOpen(sessionId));
          }
        };
        dockVisListeners.add(onChange);
        if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
        return () => {
          dockVisListeners.delete(onChange);
          if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
        };
      }, [sessionId]);
      const setForSession = useCallback((next, opts = null) => {
        if (!sessionId) return;
        const val = typeof next === 'function' ? next(getDockOpen(sessionId)) : Boolean(next);
        setDockOpen(sessionId, val, opts);
      }, [sessionId]);
      return [open, setForSession];
    }

    function renderBridgeIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': true,
      },
        h('path', {
          d: 'M6.25 9.75L9.75 6.25M4.5 7.5L3.35 8.65a2.4 2.4 0 0 0 3.4 3.4L7.9 10.9M11.5 8.5l1.15-1.15a2.4 2.4 0 0 0-3.4-3.4L8.1 5.1',
          stroke: 'currentColor',
          strokeWidth: '1.45',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })
      );
    }

    function strictCodec(typeSymbol, parse) {
      const schema = { parse };
      return { mode: 'strict', typeSymbol, create: () => schema };
    }
    function parseJsonObject(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('Expected JSON object');
      }
      return value;
    }
    function makeUnary(method, hasRequest) {
      return {
        id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
        service: REMOTE_SERVICE_NAME,
        namespace: REMOTE_SERVICE_NAME,
        method,
        invocation: { kind: 'direct' },
        parameters: hasRequest
          ? [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec(`${PACKAGE_NAME}#${method}Request`, parseJsonObject) }]
          : [],
        result: strictCodec(`${PACKAGE_NAME}#${method}Result`, parseJsonObject),
      };
    }

    // Mirror rpc-contract.js without importing a Host module in the browser.
    const BRIDGE_RPC_METHODS = [
      ['getState', false],
      ['getToken', false],
      ['exposeSession', true],
      ['removeSession', true],
      ['setDefaultSession', true],
      ['renameSessionAlias', true],
      ['clearExposed', false],
      ['bindSession', true],
      ['unbind', false],
      ['rotateToken', false],
      ['clearRecentCalls', false],
      ['launchCdpBrowser', false],
      ['refreshCdpModels', false],
      ['focusCdpTab', true],
      ['unbindCdpSession', true],
      ['setAuxRouting', true],
      ['syncCdpSession', true],
    ];
    const DESCRIPTORS = BRIDGE_RPC_METHODS.map(([method, hasRequest]) => makeUnary(method, hasRequest));
    const BRIDGE_CONNECTOR_HINT = '通过公网渠道以「LocalMCP」名称接入 Gemini 连接器即可调用本机工具';

    function unwrapRemote(res) {
      if (res && typeof res === 'object' && 'ok' in res) {
        if (!res.ok) throw new Error((res.error && res.error.message) || 'Remote call failed');
        return res.value;
      }
      return res;
    }

    function readFace(ctx) {
      const face = ctx.get?.(`remote:${REMOTE_SERVICE_NAME}`) ?? ctx.get?.(`remote.${REMOTE_SERVICE_NAME}`);
      return face && typeof face.getState === 'function' ? face : null;
    }

    async function copyToClipboard(text) {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text || ''));
        return;
      }
      const ta = document.createElement('textarea');
      ta.value = String(text || '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }

    function pad2(n) {
      return n < 10 ? `0${n}` : String(n);
    }

    function formatLastActive(ts) {
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
      const now = Date.now();
      const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
      if (diffSec < 60) return '刚刚活跃';
      if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
      const d = new Date(ts);
      const cur = new Date(now);
      const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) {
        return hhmm;
      }
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
    }

    function renderChevronIcon(expanded) {
      return h('svg', {
        className: `lmcp-chevron-svg${expanded ? ' is-open' : ''}`,
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': true,
      },
        h('path', {
          d: 'M4.5 6.25L8 9.75L11.5 6.25',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })
      );
    }

    const WIDGET_CSS = `
.lmcp-dock-wrap {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 20px;
}
.lmcp-dock-wrap * {
  box-sizing: border-box;
}
.lmcp-dock-card {
  position: relative;
  isolation: isolate;
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto;
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1, rgba(128,128,128,0.22));
  border-radius: var(--dsw-radius-md, 12px);
  box-shadow: var(--dsw-elevation-panel, 0 2px 10px rgba(0,0,0,0.08), 0 0 0 1px var(--dsw-alias-border-l1, rgba(128,128,128,0.2)));
  overflow: hidden;
}
.lmcp-dock-card::before {
  content: '';
  position: absolute;
  z-index: -1;
  inset: 0;
  border-radius: inherit;
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, #fff));
  backdrop-filter: var(--dsw-menu-backdrop-filter, none);
  pointer-events: none;
}
.lmcp-dock-bar {
  position: relative;
  isolation: isolate;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-height: 36px;
  padding: 4px 6px 4px 12px;
  cursor: pointer;
  user-select: none;
}
.lmcp-dock-highlight {
  position: absolute;
  z-index: -1;
  inset: 0;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.08));
  opacity: 0;
  transition: opacity 120ms ease, background 120ms ease;
  pointer-events: none;
}
@media (hover: hover) {
  .lmcp-dock-bar:hover > .lmcp-dock-highlight {
    opacity: 1;
  }
}
.lmcp-dock-bar:active > .lmcp-dock-highlight {
  opacity: 1;
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.14));
}
.lmcp-dock-bar:has(button:hover) > .lmcp-dock-highlight,
.lmcp-dock-bar:has(button:active) > .lmcp-dock-highlight {
  opacity: 0;
}
.lmcp-dock-left, .lmcp-dock-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.lmcp-dock-left {
  gap: 8px;
  flex: 1 1 auto;
}
.lmcp-dock-right {
  flex: none;
}
.lmcp-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-state-idle-primary, #888);
}
.lmcp-dot.ok { background: var(--dsw-alias-state-success-primary, #16a34a); }
.lmcp-dot.accent { background: var(--dsw-alias-link, #2563eb); }
.lmcp-dot.warn { background: var(--dsw-alias-state-warn-primary, #d97706); }
.lmcp-dot.err { background: var(--dsw-alias-state-error-primary, #dc2626); }
.lmcp-title {
  font-weight: 500;
  white-space: nowrap;
}
.lmcp-meta {
  color: var(--dsw-alias-label-secondary, #888);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lmcp-btn {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3));
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  border-radius: 8px;
  padding: 2px 9px;
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
}
@media (hover: hover) {
  .lmcp-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
  }
}
.lmcp-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
}
.lmcp-btn.ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #777);
  padding: 2px 7px;
}
@media (hover: hover) {
  .lmcp-btn.ghost:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
    color: var(--dsw-alias-label-primary, inherit);
  }
}
.lmcp-btn.danger-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #888);
  padding: 2px 7px;
}
@media (hover: hover) {
  .lmcp-btn.danger-ghost:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 11%, transparent);
    color: var(--dsw-alias-state-error-primary, #dc2626);
  }
}
.lmcp-btn.danger-confirm {
  border-color: var(--dsw-alias-state-error-primary, #dc2626);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 12%, transparent);
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.lmcp-btn.primary {
  background: var(--dsw-alias-brand-primary, #2563eb);
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  color: var(--dsw-alias-label-primary-inverted, #fff);
}
@media (hover: hover) {
  .lmcp-btn.primary:hover:not(:disabled) {
    background: var(--dsw-alias-brand-primary, #2563eb);
    opacity: 0.9;
  }
}
.lmcp-btn.primary:active:not(:disabled) {
  background: var(--dsw-alias-brand-primary, #2563eb);
  opacity: 0.82;
}
.lmcp-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.lmcp-chevron-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #888);
  cursor: pointer;
  flex: none;
  transition: background 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .lmcp-chevron-btn:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
    color: var(--dsw-alias-label-primary, inherit);
  }
}
.lmcp-chevron-btn:active {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
}
.lmcp-chevron-svg {
  display: block;
  transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.lmcp-chevron-svg.is-open {
  transform: rotate(180deg);
}
.lmcp-dock-wrap button:focus-visible {
  outline: 2px solid var(--dsw-alias-link, #2563eb);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .lmcp-dock-highlight, .lmcp-btn, .lmcp-chevron-btn, .lmcp-chevron-svg { transition: none !important; }
}
.lmcp-panel {
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18));
  padding: 10px 12px 11px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.lmcp-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.lmcp-section + .lmcp-section {
  padding-top: 9px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.14));
}
.lmcp-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.lmcp-section-title {
  font-size: 11.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary, #888);
}
.lmcp-sess-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.lmcp-sess-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.16));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.03));
}
.lmcp-sess-item.is-current {
  border-color: color-mix(in srgb, var(--dsw-alias-link, #2563eb) 36%, var(--dsw-alias-border-l1, rgba(128,128,128,0.2)));
}
.lmcp-sess-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-sess-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-sess-top {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.lmcp-alias-chip {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  font-weight: 550;
  padding: 0 6px;
  border-radius: 5px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-alias-btn {
  border: 1px solid transparent;
  cursor: pointer;
  line-height: 18px;
  transition: background 120ms ease, border-color 120ms ease;
}
@media (hover: hover) {
  .lmcp-alias-btn:hover:not(:disabled) {
    border-color: var(--dsw-alias-border-l2, rgba(128,128,128,0.35));
    background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.15));
  }
}
.lmcp-alias-input {
  font-family: inherit;
  font-size: 12px;
  line-height: 20px;
  height: 22px;
  width: 156px;
  padding: 0 6px;
  border-radius: 5px;
  border: 1px solid var(--dsw-alias-link, #2563eb);
  background: var(--dsw-alias-bg-layer-1, #fff);
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-link, #2563eb) 22%, transparent);
}
.lmcp-alias-err {
  font-size: 11px;
  color: var(--dsw-alias-state-error-primary, #dc2626);
  line-height: 1.4;
  margin-top: 2px;
}
.lmcp-sid-tag {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary, #888);
  white-space: nowrap;
}
.lmcp-badge {
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.12));
  color: var(--dsw-alias-label-secondary, #777);
  white-space: nowrap;
}
.lmcp-badge.accent {
  background: color-mix(in srgb, var(--dsw-alias-link, #2563eb) 14%, transparent);
  color: var(--dsw-alias-link, #2563eb);
}
.lmcp-badge.ok {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 14%, transparent);
  color: var(--dsw-alias-state-success-primary, #16a34a);
}
.lmcp-sess-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #888);
}
.lmcp-sess-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #888);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-sess-tail {
  flex: none;
  white-space: nowrap;
}
.lmcp-quick-add {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 2px;
}
.lmcp-add-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border: 1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,0.3));
  background: transparent;
  color: var(--dsw-alias-label-secondary, #777);
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  line-height: 18px;
  cursor: pointer;
  max-width: 210px;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.lmcp-chip-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.lmcp-chip-sid {
  flex: none;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  opacity: 0.78;
}
@media (hover: hover) {
  .lmcp-add-chip:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
    color: var(--dsw-alias-label-primary, inherit);
    border-style: solid;
  }
}
.lmcp-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
}
.lmcp-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary, inherit);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1 1 180px;
}
.lmcp-calls {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 120px;
  overflow-y: auto;
}
.lmcp-call-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}
.lmcp-call-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-notice {
  font-size: 11.5px;
  color: var(--dsw-alias-link, #2563eb);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 240px;
}
.lmcp-notice.err {
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.lmcp-tip {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary, #888);
  line-height: 1.5;
}
.lmcp-header-toggle-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent;
  color: var(--dsw-alias-label-secondary, currentColor);
  cursor: pointer;
  flex: none;
  transition: background 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .lmcp-header-toggle-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
    color: var(--dsw-alias-label-primary, currentColor);
  }
}
.lmcp-header-toggle-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
}
.lmcp-header-toggle-btn.is-open {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
  color: var(--dsw-alias-label-primary, currentColor);
}
@media (hover: hover) {
  .lmcp-header-toggle-btn.is-open:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
    color: var(--dsw-alias-label-primary, currentColor);
  }
}
.lmcp-tooltip-bubble {
  display: inline-flex;
  align-items: center;
  position: fixed;
  z-index: 1100;
  width: max-content;
  box-sizing: border-box;
  max-width: min(50vw, calc(100vw - 24px));
  padding: 3px 7px;
  border-radius: var(--dsw-radius-sm, 6px);
  background: var(--dsw-alias-tooltip-bg, #1f2329);
  color: var(--dsw-alias-tooltip-label, #fff);
  font-size: 13px;
  line-height: 20px;
  white-space: pre-line;
  overflow-wrap: break-word;
  pointer-events: none;
  transform: translateX(-50%);
  animation: lmcp-tooltip-in 150ms var(--ds-ease-in-out, ease-in-out);
}
@keyframes lmcp-tooltip-in {
  from { opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .lmcp-tooltip-bubble { animation: none; }
}
.lmcp-header-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary, #16a34a);
  box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-primary, #fff);
  pointer-events: none;
}
.lmcp-header-dot.other {
  background: var(--dsw-alias-link, #2563eb);
}
.lmcp-sync-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-secondary, rgba(128,128,128,0.08));
}
.lmcp-sync-seg-btn {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #666);
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 5px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.lmcp-sync-seg-btn:hover {
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-sync-seg-btn.active {
  background: var(--dsw-alias-bg-primary, #fff);
  color: var(--dsw-alias-label-primary, inherit);
  box-shadow: 0 1px 2px rgba(0,0,0,0.08);
}
.lmcp-dot.pulse {
  background: var(--dsw-alias-link, #2563eb);
  animation: lmcp-pulse 1.4s ease-in-out infinite;
}
@keyframes lmcp-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
.lmcp-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 10%, transparent);
  color: var(--dsw-alias-state-success-primary, #16a34a);
  border-radius: 8px;
  padding: 2px 9px;
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}
.lmcp-status-chip.busy {
  border-color: color-mix(in srgb, var(--dsw-alias-link, #2563eb) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-link, #2563eb) 10%, transparent);
  color: var(--dsw-alias-link, #2563eb);
}
.lmcp-status-chip.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 35%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 11%, transparent);
  color: var(--dsw-alias-state-warn-primary, #d97706);
}
@media (hover: hover) {
  .lmcp-status-chip:hover:not(:disabled) {
    filter: brightness(0.95);
  }
}
.lmcp-aux-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 2px;
}
.lmcp-aux-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-select {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3));
  background: var(--dsw-alias-bg-layer-1, #fff);
  color: var(--dsw-alias-label-primary, inherit);
  border-radius: 7px;
  padding: 2px 8px;
  font-size: 11.5px;
  line-height: 1.5;
  height: 24px;
  max-width: 220px;
  cursor: pointer;
}
.lmcp-diverge-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary, #d97706) 9%, transparent);
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-diverge-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.14));
}
.lmcp-chat-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.16));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.03));
}
.lmcp-chat-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.lmcp-chat-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lmcp-chat-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 6px 0;
}
.lmcp-setting-row + .lmcp-setting-row {
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.12));
}
.lmcp-setting-label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.lmcp-setting-label .lmcp-mono {
  flex: none;
  max-width: 100%;
  line-height: 1.4;
}
.lmcp-setting-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-config-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  font-family: var(--dsw-alias-font-sans, inherit);
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-config-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,0.03));
}
.lmcp-config-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.lmcp-config-card-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 220px;
}
.lmcp-config-card-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-config-card-desc {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #6b7280);
  line-height: 1.45;
}
.lmcp-model-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.lmcp-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22));
  background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.06));
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-model-chip.current {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, #10b981) 11%, transparent);
  color: var(--dsw-alias-state-success-primary, #059669);
  font-weight: 500;
}
.lmcp-config-notice-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 32%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-info-primary, #2563eb) 8%, transparent);
  font-size: 12px;
  color: var(--dsw-alias-label-primary, inherit);
}
.lmcp-config-notice-bar.err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #dc2626) 9%, transparent);
  color: var(--dsw-alias-state-error-primary, #dc2626);
}
.lmcp-models-footer-wrap {
  margin-top: 12px;
}
.lmcp-config-divider {
  height: 1px;
  background: var(--dsw-alias-border-l1, rgba(128,128,128,0.14));
  margin: 2px 0;
}
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined' || !document.head) return () => {};
          let styleEl = document.getElementById(STYLE_EL_ID);
          if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = STYLE_EL_ID;
            document.head.appendChild(styleEl);
          }
          styleEl.textContent = WIDGET_CSS;
          return () => {
            const el = document.getElementById(STYLE_EL_ID);
            if (el) el.remove();
          };
        }, 'localmcp-bridge: dock-style');

        const mountListeners = new Set();
        const notifyMounted = () => {
          for (const fn of mountListeners) {
            try { fn(); } catch (_) {}
          }
        };

        let sharedBridgeState = null;
        const stateListeners = new Set();
        const publishBridgeState = (next) => {
          sharedBridgeState = next;
          for (const fn of stateListeners) {
            try { fn(next); } catch (_) {}
          }
        };

        function BridgeHeaderToggle(props) {
          const currentSessionId = props && props.sessionId ? String(props.sessionId) : '';
          const [dockOpen, setOpen] = useDockOpen(currentSessionId);
          const [state, setState] = useState(() => sharedBridgeState);

          useEffect(() => {
            const onState = (next) => setState(next);
            stateListeners.add(onState);
            const poll = async () => {
              const face = readFace(ctx);
              if (!face) return;
              try {
                const data = unwrapRemote(await face.getState());
                if (data) publishBridgeState(data);
              } catch (_) { /* ignore */ }
            };
            poll();
            mountListeners.add(poll);
            const timer = setInterval(poll, 12000);
            return () => {
              stateListeners.delete(onState);
              mountListeners.delete(poll);
              clearInterval(timer);
            };
          }, [currentSessionId]);

          const exposedSessions = (state && Array.isArray(state.exposedSessions)) ? state.exposedSessions : [];
          const isExposedHere = Boolean(currentSessionId && exposedSessions.some((s) => s.sessionId === currentSessionId));
          const hasAnyExposed = exposedSessions.length > 0;
          const cdpInfo = (state && state.cdp && typeof state.cdp === 'object') ? state.cdp : null;
          const myBinding = (cdpInfo && cdpInfo.bindings && currentSessionId) ? cdpInfo.bindings[currentSessionId] || null : null;
          const isBoundHere = Boolean(myBinding && myBinding.chatUrl);
          const statusText = isExposedHere
            ? (isBoundHere ? '已绑定网页对话' : '当前会话已接入工具桥接')
            : (hasAnyExposed ? `已有 ${exposedSessions.length} 个会话接入工具桥接` : '');
          const baseLabel = `${dockOpen ? '隐藏' : '打开'}「DSH 原生 Gemini Web 会话」面板`;
          const label = statusText ? `${baseLabel} · ${statusText}` : baseLabel;

          return h(DshTooltip, { label, side: 'bottom', delayMs: 500, portal: true },
            h('button', {
              className: `lmcp-header-toggle-btn${dockOpen ? ' is-open' : ''}`,
              type: 'button',
              'aria-label': label,
              'aria-expanded': dockOpen,
              onClick: () => {
                if (dockOpen) setOpen(false);
                else setOpen(true, { expand: true });
              },
            },
              renderBridgeIcon(),
              isExposedHere
                ? h('span', { className: 'lmcp-header-dot', 'aria-hidden': true })
                : (hasAnyExposed ? h('span', { className: 'lmcp-header-dot other', 'aria-hidden': true }) : null)
            )
          );
        }

        ctx.inject(['remote'], (scope) => {
          scope.effect(() => {
            let active = true;
            let mountDisposer = null;
            const remoteSvc = scope.get?.('remote') ?? scope.remote;
            if (remoteSvc && typeof remoteSvc.$mount === 'function') {
              Promise.resolve(remoteSvc.$mount({ package: PACKAGE_NAME, descriptors: DESCRIPTORS }))
                .then((disp) => {
                  if (!active) {
                    if (typeof disp === 'function') disp();
                    return;
                  }
                  if (typeof disp === 'function') mountDisposer = disp;
                  notifyMounted();
                })
                .catch(() => {});
            }
            return () => {
              active = false;
              if (typeof mountDisposer === 'function') {
                try { mountDisposer(); } catch (_) {}
              }
            };
          }, 'localmcp-bridge: client-mount');
        });

        function BridgeDockWidget(props) {
          const currentSessionId = props && props.sessionId ? String(props.sessionId) : '';
          const [dockOpen, setDockOpenForSession] = useDockOpen(currentSessionId);
          const [expanded, setExpanded] = useState(() => consumeDockExpandOnOpen(currentSessionId));
          const [activeTab, setActiveTab] = useState('chat'); // 'chat' | 'sessions' | 'settings'
          const [state, setState] = useState(() => sharedBridgeState);
          const [busy, setBusy] = useState(false);
          const [notice, setNotice] = useState('');
          const [noticeIsErr, setNoticeIsErr] = useState(false);
          const [confirmAction, setConfirmAction] = useState(null); // 'clear' | 'rotate' | null
          const [editingSessionId, setEditingSessionId] = useState(null);
          const [editingAlias, setEditingAlias] = useState('');
          const [editingError, setEditingError] = useState('');
          const composingRef = useRef(false);
          const noticeTimerRef = useRef(null);
          const confirmTimerRef = useRef(null);

          useEffect(() => () => {
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
            if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
          }, []);

          const showNotice = useCallback((msg, isErr = false) => {
            setNotice(msg);
            setNoticeIsErr(Boolean(isErr));
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
            noticeTimerRef.current = setTimeout(() => {
              setNotice('');
              setNoticeIsErr(false);
              noticeTimerRef.current = null;
            }, 3000);
          }, []);

          useEffect(() => {
            if (consumeDockExpandOnOpen(currentSessionId)) {
              setExpanded(true);
            } else if (!getDockOpen(currentSessionId)) {
              setExpanded(false);
            }
            const onVisChange = (changedId, nextOpen, shouldExpand) => {
              if (changedId !== currentSessionId) return;
              if (nextOpen && shouldExpand) {
                dockExpandOnOpen.delete(currentSessionId);
                setExpanded(true);
              } else if (!nextOpen) {
                setExpanded(false);
              }
            };
            dockVisListeners.add(onVisChange);
            return () => { dockVisListeners.delete(onVisChange); };
          }, [currentSessionId]);

          useEffect(() => {
            if (!expanded) {
              setEditingSessionId(null);
              setEditingAlias('');
              setEditingError('');
            }
          }, [expanded]);

          const armOrRunConfirm = useCallback((kind, onConfirmed) => {
            if (confirmAction === kind) {
              if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
              confirmTimerRef.current = null;
              setConfirmAction(null);
              onConfirmed();
              return;
            }
            setConfirmAction(kind);
            if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
            confirmTimerRef.current = setTimeout(() => {
              setConfirmAction((prev) => (prev === kind ? null : prev));
              confirmTimerRef.current = null;
            }, 4000);
          }, [confirmAction]);

          const refresh = useCallback(async () => {
            const face = readFace(ctx);
            if (!face) return;
            try {
              const data = unwrapRemote(await face.getState());
              if (data) publishBridgeState(data);
            } catch (_) { /* ignore transient disconnect */ }
          }, []);

          useEffect(() => {
            const onState = (next) => setState(next);
            stateListeners.add(onState);
            return () => { stateListeners.delete(onState); };
          }, []);

          useEffect(() => {
            if (!dockOpen) return () => {};
            refresh();
            mountListeners.add(refresh);
            const timer = setInterval(refresh, expanded ? 2500 : 8000);
            return () => {
              mountListeners.delete(refresh);
              clearInterval(timer);
            };
          }, [refresh, expanded, currentSessionId, dockOpen]);

          const runAction = useCallback(async (fn, okMsg) => {
            const face = readFace(ctx);
            if (!face) {
              showNotice('桥接服务尚未就绪');
              return;
            }
            setBusy(true);
            try {
              const res = unwrapRemote(await fn(face));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) publishBridgeState(res);
              else await refresh();
              if (okMsg) showNotice(okMsg);
            } catch (err) {
              showNotice((err && err.message) || '操作失败', true);
            } finally {
              setBusy(false);
            }
          }, [refresh, showNotice]);

          if (!dockOpen) return null;

          const exposedSessions = (state && Array.isArray(state.exposedSessions)) ? state.exposedSessions : [];
          const exposedCount = exposedSessions.length;
          const myExposed = currentSessionId
            ? exposedSessions.find((s) => s.sessionId === currentSessionId) || null
            : null;
          const isExposedHere = Boolean(myExposed);
          const cdpInfo = (state && state.cdp && typeof state.cdp === 'object') ? state.cdp : null;
          const myBinding = (cdpInfo && cdpInfo.bindings && currentSessionId) ? cdpInfo.bindings[currentSessionId] || null : null;
          const isBoundHere = Boolean(myBinding && myBinding.chatUrl);
          const modelCount = (cdpInfo && typeof cdpInfo.modelCount === 'number') ? cdpInfo.modelCount : 0;
          const cdpProfileDir = (cdpInfo && cdpInfo.profileDir) ? cdpInfo.profileDir : 'localmcp-chrome-profile';
          const browserStatus = (cdpInfo && cdpInfo.browserStatus) || 'disconnected';
          const browserConnected = browserStatus === 'connected' || browserStatus === 'busy';
          const browserBusy = browserStatus === 'busy';
          const browserNeedsLogin = browserStatus === 'needs_login';
          const auxRouting = (cdpInfo && cdpInfo.auxRouting && typeof cdpInfo.auxRouting === 'object')
            ? cdpInfo.auxRouting
            : { mode: 'auto', provider: '', model: '' };
          const availableAuxModels = (cdpInfo && Array.isArray(cdpInfo.availableAuxModels)) ? cdpInfo.availableAuxModels : [];
          const autoAuxTarget = (cdpInfo && cdpInfo.autoAuxTarget) || '';
          const isDivergedHere = Boolean(myBinding && myBinding.diverged);
          const divergenceInfo = (myBinding && myBinding.divergence) || null;

          const startRename = (s) => {
            setEditingSessionId(s.sessionId);
            setEditingAlias(s.alias || '');
            setEditingError('');
          };
          const cancelRename = () => {
            setEditingSessionId(null);
            setEditingAlias('');
            setEditingError('');
          };
          const commitRename = async (s) => {
            const nextAlias = editingAlias.trim();
            if (!nextAlias || nextAlias === s.alias) {
              cancelRename();
              return;
            }
            const face = readFace(ctx);
            if (!face) {
              setEditingError('桥接服务尚未就绪');
              return;
            }
            setBusy(true);
            setEditingError('');
            try {
              const res = unwrapRemote(await face.renameSessionAlias({ sessionId: s.sessionId, alias: nextAlias }));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) setState(res);
              else await refresh();
              cancelRename();
              showNotice(`已重命名为 ${nextAlias}`);
            } catch (err) {
              setEditingError((err && err.message) || '重命名失败');
            } finally {
              setBusy(false);
            }
          };

          let dotCls = 'lmcp-dot';
          let statusLabel = '正在初始化…';
          if (state) {
            if (!state.listening) {
              dotCls = 'lmcp-dot err';
              statusLabel = `MCP 监听失败 :${state.port}`;
            } else if (browserBusy) {
              dotCls = 'lmcp-dot pulse';
              statusLabel = isBoundHere ? '网页生成中…' : '浏览器忙碌中…';
            } else if (browserNeedsLogin) {
              dotCls = 'lmcp-dot warn';
              statusLabel = '请登录 Google / Gemini';
            } else if (isDivergedHere) {
              dotCls = 'lmcp-dot warn';
              statusLabel = '对话有分叉，点击处理';
            } else if (browserConnected && isBoundHere) {
              dotCls = 'lmcp-dot ok';
              statusLabel = myBinding.title
                ? myBinding.title.replace(/\s*-\s*Google Gemini$/i, '')
                : '已绑定网页对话';
            } else if (browserConnected) {
              dotCls = 'lmcp-dot ok';
              statusLabel = modelCount > 0 ? `${modelCount} 个网页模型就绪` : '调试浏览器已就绪';
            } else {
              dotCls = 'lmcp-dot';
              statusLabel = '未连接调试浏览器';
            }
          }

          const handleSyncAction = (mode, okLabel) => {
            if (!currentSessionId) return;
            runAction(async (f) => {
              const res = await f.syncCdpSession({ sessionId: currentSessionId, mode });
              return res;
            }, okLabel);
          };

          const handleAuxModeChange = (nextMode) => {
            let nextProvider = '';
            let nextModel = '';
            if (nextMode === 'model') {
              if (auxRouting.provider && auxRouting.model) {
                nextProvider = auxRouting.provider;
                nextModel = auxRouting.model;
              } else if (availableAuxModels.length > 0) {
                nextProvider = availableAuxModels[0].provider;
                nextModel = availableAuxModels[0].model;
              }
            }
            runAction(
              (f) => f.setAuxRouting({ mode: nextMode, provider: nextProvider, model: nextModel }),
              nextMode === 'auto'
                ? '后台任务：自动选其他 API 模型'
                : (nextMode === 'model'
                  ? '后台任务：已切换为指定模型'
                  : (nextMode === 'tab' ? '后台任务：独立临时网页标签页' : '后台任务：已关闭分流'))
            );
          };

          const handleAuxModelChange = (val) => {
            const sep = val.indexOf('::');
            if (sep <= 0) return;
            const provider = val.slice(0, sep);
            const model = val.slice(sep + 2);
            runAction(
              (f) => f.setAuxRouting({ mode: 'model', provider, model }),
              `后台任务已锁定：${provider} / ${model}`
            );
          };

          return h('section', { className: 'lmcp-dock-wrap', 'aria-label': '「DSH 原生 Gemini Web 会话」面板' },
            h('div', { className: 'lmcp-dock-card' },
              h('div', {
                className: 'lmcp-dock-bar',
                onClick: () => setExpanded((v) => !v),
              },
                h('span', { className: 'lmcp-dock-highlight', 'aria-hidden': true }),
                h('div', { className: 'lmcp-dock-left' },
                  h('span', { className: dotCls }),
                  h('span', { className: 'lmcp-title' }, 'Gemini Web'),
                  h('span', { className: 'lmcp-meta' }, statusLabel),
                  notice ? h('span', { className: `lmcp-notice${noticeIsErr ? ' err' : ''}`, role: 'status', 'aria-live': 'polite', title: notice }, `· ${notice}`) : null
                ),
                h('div', {
                  className: 'lmcp-dock-right',
                  onClick: (e) => e.stopPropagation(),
                },
                  browserConnected
                    ? h('button', {
                        className: `lmcp-status-chip${browserBusy ? ' busy' : ''}`,
                        type: 'button',
                        disabled: busy,
                        title: `调试浏览器已连接（${cdpInfo && cdpInfo.cdpUrl ? cdpInfo.cdpUrl : ''}），点击检查或唤起`,
                        onClick: () => runAction((f) => f.launchCdpBrowser(), '调试浏览器已连接'),
                      },
                        h('span', { className: `lmcp-dot ${browserBusy ? 'pulse' : 'ok'}` }),
                        browserBusy ? '生成中' : '已连接'
                      )
                    : (browserNeedsLogin
                      ? h('button', {
                          className: 'lmcp-status-chip warn',
                          type: 'button',
                          disabled: busy,
                          title: '调试浏览器已启动，请在窗口中完成 Google / Gemini 登录',
                          onClick: () => runAction((f) => f.launchCdpBrowser(), '请在新窗口中登录 Google / Gemini'),
                        }, '去登录')
                      : h('button', {
                          className: 'lmcp-btn primary',
                          type: 'button',
                          disabled: busy,
                          title: `启动独立无弹窗调试浏览器（配置目录：${cdpProfileDir}）`,
                          onClick: () => runAction((f) => f.launchCdpBrowser(), '独立调试浏览器已就绪'),
                        }, '启动浏览器')),
                  currentSessionId && isBoundHere
                    ? h('button', {
                        className: 'lmcp-btn',
                        type: 'button',
                        disabled: busy,
                        onClick: () => runAction((f) => f.focusCdpTab({ sessionId: currentSessionId }), '已切换至当前网页对话'),
                      }, '打开对话')
                    : null,
                  h(DshTooltip, { label: expanded ? '收起详情' : '展开详情', side: 'bottom', delayMs: 500, portal: true },
                    h('button', {
                      className: 'lmcp-chevron-btn',
                      type: 'button',
                      'aria-label': expanded ? '收起详情' : '展开详情',
                      'aria-expanded': expanded ? 'true' : 'false',
                      onClick: () => setExpanded((v) => !v),
                    }, renderChevronIcon(expanded))
                  ),
                  h(DshTooltip, { label: '隐藏「DSH 原生 Gemini Web 会话」面板', side: 'bottom', delayMs: 500, portal: true },
                    h('button', {
                      className: 'lmcp-chevron-btn',
                      type: 'button',
                      'aria-label': '隐藏「DSH 原生 Gemini Web 会话」面板',
                      onClick: () => setDockOpenForSession(false),
                    }, '×')
                  )
                )
              ),
              expanded && state
                ? h('div', { className: 'lmcp-panel' },
                    // Compact 3-tab navigation bar
                    h('div', { className: 'lmcp-tabs-bar' },
                      h('div', { className: 'lmcp-sync-seg', role: 'tablist', 'aria-label': '「DSH 原生 Gemini Web 会话」面板分区' },
                        h('button', {
                          className: `lmcp-sync-seg-btn${activeTab === 'chat' ? ' active' : ''}`,
                          type: 'button',
                          role: 'tab',
                          'aria-selected': activeTab === 'chat',
                          onClick: () => setActiveTab('chat'),
                        }, isDivergedHere ? '对话 · 分叉' : '对话'),
                        h('button', {
                          className: `lmcp-sync-seg-btn${activeTab === 'sessions' ? ' active' : ''}`,
                          type: 'button',
                          role: 'tab',
                          'aria-selected': activeTab === 'sessions',
                          onClick: () => setActiveTab('sessions'),
                        }, exposedCount > 0 ? `会话 (${exposedCount})` : '会话'),
                        h('button', {
                          className: `lmcp-sync-seg-btn${activeTab === 'settings' ? ' active' : ''}`,
                          type: 'button',
                          role: 'tab',
                          'aria-selected': activeTab === 'settings',
                          onClick: () => setActiveTab('settings'),
                        }, '设置')
                      ),
                      h('span', { className: 'lmcp-meta' },
                        state.listening ? `工具桥接 :${state.port} · ${state.toolCount} 工具` : `桥接异常 :${state.port}`
                      )
                    ),

                    // Tab 1: Current Chat & Sync
                    activeTab === 'chat'
                      ? h('div', { className: 'lmcp-section' },
                          h('div', { className: 'lmcp-chat-card' },
                            h('div', { className: 'lmcp-chat-info' },
                              h('div', { className: 'lmcp-chat-title', title: isBoundHere ? myBinding.chatUrl : '' },
                                isBoundHere
                                  ? (myBinding.title ? myBinding.title.replace(/\s*-\s*Google Gemini$/i, '') : '已绑定 Gemini 网页对话')
                                  : '当前会话尚未绑定网页对话'
                              ),
                              h('div', { className: 'lmcp-meta' },
                                isBoundHere
                                  ? `已发现 ${modelCount} 个模型 · 网页 ${myBinding.webTurnCount || 0} 轮`
                                  : `选 Gemini Web 模型发消息后自动 1:1 绑定 · 已发现 ${modelCount} 个模型`
                              )
                            ),
                            h('div', { className: 'lmcp-chat-actions' },
                              currentSessionId && isBoundHere
                                ? h('button', {
                                    className: 'lmcp-btn',
                                    type: 'button',
                                    disabled: busy || browserBusy,
                                    title: '拉取你在 Gemini 网页端单独发的消息与回复到当前 DSH 对话',
                                    onClick: () => handleSyncAction('pull', '已完成同步检查'),
                                  }, '同步网页记录')
                                : null,
                              h('button', {
                                className: 'lmcp-btn',
                                type: 'button',
                                disabled: busy || browserBusy,
                                onClick: () => runAction((f) => f.refreshCdpModels(), '已刷新网页模型列表'),
                              }, '刷新模型'),
                              currentSessionId && isBoundHere
                                ? h('button', {
                                    className: 'lmcp-btn ghost',
                                    type: 'button',
                                    disabled: busy || browserBusy,
                                    title: '断开当前网页链接，下次在 DSH 发消息时自动创建全新的 Gemini 网页对话',
                                    onClick: () => runAction((f) => f.unbindCdpSession({ sessionId: currentSessionId }), '已断开绑定，下次发消息将新开网页对话'),
                                  }, '新开网页对话')
                                : null
                            )
                          ),
                          isDivergedHere
                            ? h('div', { className: 'lmcp-diverge-banner', role: 'alert' },
                                h('div', null,
                                  'DSH 与网页端同时产生了新对话' +
                                  (divergenceInfo
                                    ? `（DSH +${divergenceInfo.dshAheadCount || 0} 轮 · 网页 +${divergenceInfo.webAheadCount || 0} 轮），请选择合并方式：`
                                    : '，请选择合并方式：')
                                ),
                                h('div', { className: 'lmcp-diverge-actions' },
                                  h('button', {
                                    className: 'lmcp-btn primary',
                                    type: 'button',
                                    disabled: busy || browserBusy,
                                    onClick: () => handleSyncAction('merge', '已合并双方记录并更新同步水位'),
                                  }, '合并同步'),
                                  h('button', {
                                    className: 'lmcp-btn',
                                    type: 'button',
                                    disabled: busy || browserBusy,
                                    onClick: () => handleSyncAction('pull_only', '已仅拉取网页端新增记录'),
                                  }, '仅拉取网页'),
                                  h('button', {
                                    className: 'lmcp-btn ghost',
                                    type: 'button',
                                    disabled: busy || browserBusy,
                                    onClick: () => handleSyncAction('rebind_fresh', '已以 DSH 为准，下次发消息将新开网页对话'),
                                  }, '以 DSH 为准（新开对话）')
                                )
                              )
                            : null
                        )
                      : null,

                    // Tab 2: Auto-Exposed Active Sessions & Recent Tool Calls
                    activeTab === 'sessions'
                      ? h(React.Fragment, null,
                          h('div', { className: 'lmcp-section' },
                            h('div', { className: 'lmcp-section-head' },
                              h('span', { className: 'lmcp-section-title' }, `活跃会话（${exposedCount}）`),
                              h('div', { className: 'lmcp-dock-right' },
                                exposedCount > 1
                                  ? h('button', {
                                      className: `lmcp-btn ${confirmAction === 'clear' ? 'danger-confirm' : 'danger-ghost'}`,
                                      type: 'button',
                                      disabled: busy,
                                      onClick: () => armOrRunConfirm('clear', () => runAction((f) => f.clearExposed(), '已清空活跃会话')),
                                    }, confirmAction === 'clear' ? '确认清空？' : '清空全部')
                                  : null,
                                h('button', {
                                  className: 'lmcp-btn ghost',
                                  type: 'button',
                                  disabled: busy,
                                  onClick: () => refresh(),
                                }, '刷新')
                              )
                            ),
                            exposedCount > 0
                              ? h('div', { className: 'lmcp-sess-list' },
                                exposedSessions.map((s) => {
                                  const isHere = s.sessionId === currentSessionId;
                                  const isEditing = editingSessionId === s.sessionId;
                                  const activeLabel = formatLastActive(s.lastActiveAt);
                                  const tailMeta = [activeLabel || null, `${s.toolCount} 工具`].filter(Boolean).join(' · ');
                                  return h('div', {
                                    key: s.sessionId,
                                    className: `lmcp-sess-item${isHere ? ' is-current' : ''}`,
                                  },
                                    h('div', { className: 'lmcp-sess-main' },
                                      h('span', { className: 'lmcp-dot ok' }),
                                      h('div', { className: 'lmcp-sess-text' },
                                        h('div', { className: 'lmcp-sess-top' },
                                          isEditing
                                            ? h('input', {
                                                className: 'lmcp-alias-input',
                                                type: 'text',
                                                value: editingAlias,
                                                autoFocus: true,
                                                maxLength: 32,
                                                placeholder: '输入别名，回车保存',
                                                'aria-label': '编辑会话别名',
                                                onChange: (e) => {
                                                  setEditingAlias(e.target.value);
                                                  if (editingError) setEditingError('');
                                                },
                                                onCompositionStart: () => { composingRef.current = true; },
                                                onCompositionEnd: () => { composingRef.current = false; },
                                                onKeyDown: (e) => {
                                                  if (composingRef.current || (e.nativeEvent && e.nativeEvent.isComposing) || e.keyCode === 229) {
                                                    return;
                                                  }
                                                  if (e.key === 'Enter') {
                                                    e.preventDefault();
                                                    commitRename(s);
                                                  } else if (e.key === 'Escape') {
                                                    e.preventDefault();
                                                    cancelRename();
                                                  }
                                                },
                                                onBlur: () => cancelRename(),
                                              })
                                            : h('button', {
                                                className: 'lmcp-alias-chip lmcp-alias-btn',
                                                type: 'button',
                                                disabled: busy,
                                                title: '点击修改别名（回车保存）',
                                                'aria-label': `修改别名 ${s.alias}`,
                                                onClick: () => startRename(s),
                                              }, s.alias),
                                          s.shortId
                                            ? h('span', { className: 'lmcp-sid-tag', title: `Session ID: ${s.sessionId}` }, `#${s.shortId}`)
                                            : null,
                                          isHere ? h('span', { className: 'lmcp-badge ok' }, '当前') : null,
                                          s.remoteHost ? h('span', { className: 'lmcp-badge' }, `远程:${s.remoteHost}`) : null
                                        ),
                                        isEditing && editingError
                                          ? h('div', { className: 'lmcp-alias-err', role: 'alert' }, editingError)
                                          : null,
                                        h('div', {
                                          className: 'lmcp-sess-sub',
                                          title: `${s.cwd || ''}${s.cwd ? ' · ' : ''}${s.sessionId}`,
                                        },
                                          h('span', { className: 'lmcp-sess-path' }, s.cwd || '(未知目录)'),
                                          h('span', { className: 'lmcp-sess-tail' }, `· ${tailMeta}`)
                                        )
                                      )
                                    ),
                                    h('div', { className: 'lmcp-dock-right' },
                                      h('button', {
                                        className: 'lmcp-btn danger-ghost',
                                        type: 'button',
                                        disabled: busy,
                                        onClick: () => runAction((f) => f.removeSession({ sessionId: s.sessionId }), `已移出 ${s.alias}`),
                                      }, '移出')
                                    )
                                  );
                                })
                              )
                              : h('div', { className: 'lmcp-tip' }, '暂无活跃会话。选中 Gemini Web 模型发消息后会自动接入。')
                          ),
                          h('div', { className: 'lmcp-section' },
                            h('div', { className: 'lmcp-section-head' },
                              h('span', { className: 'lmcp-section-title' }, '近期工具调用'),
                              state.recentCalls && state.recentCalls.length > 0
                                ? h('button', {
                                    className: 'lmcp-btn ghost',
                                    type: 'button',
                                    disabled: busy,
                                    onClick: () => runAction((f) => f.clearRecentCalls(), '已清空记录'),
                                  }, '清空')
                                : null
                            ),
                            h('div', { className: 'lmcp-calls' },
                              (state.recentCalls && state.recentCalls.length > 0)
                                ? state.recentCalls.slice(0, 6).map((c) => h('div', { key: c.id, className: 'lmcp-call-item' },
                                    h('div', { className: 'lmcp-call-left' },
                                      c.sessionAlias ? h('span', { className: 'lmcp-alias-chip' }, c.sessionAlias) : null,
                                      h('span', { className: 'lmcp-mono', title: `${c.tool} ${c.argsSummary}` }, `${c.tool} ${c.argsSummary}`)
                                    ),
                                    h('span', { className: 'lmcp-meta' }, `${c.status === 'running' ? '执行中…' : `${c.durationMs}ms · ${c.status}`}`)
                                  ))
                                : h('div', { className: 'lmcp-meta' }, '暂无工具调用记录')
                            )
                          )
                        )
                      : null,

                    // Tab 3: Settings (Auxiliary Routing, MCP Credentials, Chrome Profile)
                    activeTab === 'settings'
                      ? h('div', { className: 'lmcp-section' },
                          h('div', { className: 'lmcp-setting-row' },
                            h('div', { className: 'lmcp-setting-label' },
                              h('span', { className: 'lmcp-setting-name' }, '后台任务分流'),
                              h('span', { className: 'lmcp-meta' }, '标题、Timeline、摘要等插件请求')
                            ),
                            h('div', { className: 'lmcp-aux-controls' },
                              h('select', {
                                className: 'lmcp-select',
                                value: auxRouting.mode || 'auto',
                                disabled: busy,
                                'aria-label': '后台任务分流策略',
                                onChange: (e) => handleAuxModeChange(e.target.value),
                              },
                                h('option', { value: 'auto' }, autoAuxTarget ? `自动 (${autoAuxTarget})` : '自动选其他 API 模型'),
                                h('option', { value: 'model', disabled: availableAuxModels.length === 0 }, '指定模型…'),
                                h('option', { value: 'tab' }, '独立临时网页标签页'),
                                h('option', { value: 'off' }, '关闭（安静跳过）')
                              ),
                              auxRouting.mode === 'model' && availableAuxModels.length > 0
                                ? h('select', {
                                    className: 'lmcp-select',
                                    value: (auxRouting.provider && auxRouting.model)
                                      ? `${auxRouting.provider}::${auxRouting.model}`
                                      : `${availableAuxModels[0].provider}::${availableAuxModels[0].model}`,
                                    disabled: busy,
                                    'aria-label': '指定后台任务模型',
                                    onChange: (e) => handleAuxModelChange(e.target.value),
                                  },
                                    availableAuxModels.map((m) => h('option', {
                                      key: `${m.provider}::${m.model}`,
                                      value: `${m.provider}::${m.model}`,
                                    }, m.label || `${m.provider} / ${m.model}`))
                                  )
                                : null
                            )
                          ),
                          h('div', { className: 'lmcp-setting-row' },
                            h('div', { className: 'lmcp-setting-label' },
                              h('span', { className: 'lmcp-setting-name' }, '会话工具桥接 MCP'),
                              h('span', { className: 'lmcp-mono', title: state.url }, state.url),
                              h('span', { className: 'lmcp-meta', title: BRIDGE_CONNECTOR_HINT }, BRIDGE_CONNECTOR_HINT)
                            ),
                            h('div', { className: 'lmcp-dock-right' },
                              h('button', {
                                className: 'lmcp-btn',
                                type: 'button',
                                onClick: async () => {
                                  try {
                                    await copyToClipboard(state.url);
                                    showNotice('已复制桥接 MCP 地址');
                                  } catch (_) { showNotice('复制失败'); }
                                },
                              }, '复制地址'),
                              h('button', {
                                className: 'lmcp-btn',
                                type: 'button',
                                disabled: busy,
                                onClick: async () => {
                                  const face = readFace(ctx);
                                  if (!face) return;
                                  try {
                                    const data = unwrapRemote(await face.getToken());
                                    await copyToClipboard(data.token);
                                    showNotice('已复制 Bearer Token');
                                  } catch (_) { showNotice('复制 Token 失败'); }
                                },
                              }, '复制 Token'),
                              h('button', {
                                className: `lmcp-btn ${confirmAction === 'rotate' ? 'danger-confirm' : 'ghost'}`,
                                type: 'button',
                                disabled: busy,
                                onClick: () => armOrRunConfirm('rotate', () => runAction((f) => f.rotateToken(), '已轮换 Token，请同步更新公网网关上游配置')),
                              }, confirmAction === 'rotate' ? '确认轮换？' : '轮换')
                            )
                          ),
                          h('div', { className: 'lmcp-setting-row' },
                            h('div', { className: 'lmcp-setting-label' },
                              h('span', { className: 'lmcp-setting-name' }, '独立浏览器配置目录'),
                              h('span', { className: 'lmcp-mono', title: cdpProfileDir }, cdpProfileDir)
                            )
                          )
                        )
                      : null
                  )
                : null
            )
          );
        }

        function useGlobalBridgeControls(pollIntervalMs = 6000) {
          const [state, setState] = useState(() => sharedBridgeState);
          const [busy, setBusy] = useState(false);
          const [notice, setNotice] = useState('');
          const [noticeIsErr, setNoticeIsErr] = useState(false);
          const [confirmAction, setConfirmAction] = useState(null);
          const [editingSessionId, setEditingSessionId] = useState(null);
          const [editingAlias, setEditingAlias] = useState('');
          const [editingError, setEditingError] = useState('');
          const composingRef = useRef(false);
          const noticeTimerRef = useRef(null);
          const confirmTimerRef = useRef(null);

          useEffect(() => () => {
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
            if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
          }, []);

          const showNotice = useCallback((msg, isErr = false) => {
            setNotice(msg);
            setNoticeIsErr(Boolean(isErr));
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
            noticeTimerRef.current = setTimeout(() => {
              setNotice('');
              setNoticeIsErr(false);
              noticeTimerRef.current = null;
            }, 3500);
          }, []);

          const armOrRunConfirm = useCallback((kind, onConfirmed) => {
            if (confirmAction === kind) {
              if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
              confirmTimerRef.current = null;
              setConfirmAction(null);
              onConfirmed();
              return;
            }
            setConfirmAction(kind);
            if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
            confirmTimerRef.current = setTimeout(() => {
              setConfirmAction((prev) => (prev === kind ? null : prev));
              confirmTimerRef.current = null;
            }, 4000);
          }, [confirmAction]);

          const refresh = useCallback(async () => {
            const face = readFace(ctx);
            if (!face) return;
            try {
              const data = unwrapRemote(await face.getState());
              if (data) publishBridgeState(data);
            } catch (_) { /* ignore transient disconnect */ }
          }, []);

          useEffect(() => {
            const onState = (next) => setState(next);
            stateListeners.add(onState);
            refresh();
            mountListeners.add(refresh);
            const timer = setInterval(refresh, pollIntervalMs);
            return () => {
              stateListeners.delete(onState);
              mountListeners.delete(refresh);
              clearInterval(timer);
            };
          }, [refresh, pollIntervalMs]);

          const runAction = useCallback(async (fn, okMsg) => {
            const face = readFace(ctx);
            if (!face) {
              showNotice('桥接服务尚未就绪', true);
              return;
            }
            setBusy(true);
            try {
              const res = unwrapRemote(await fn(face));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) publishBridgeState(res);
              else await refresh();
              if (okMsg) showNotice(okMsg);
            } catch (err) {
              showNotice((err && err.message) || '操作失败', true);
            } finally {
              setBusy(false);
            }
          }, [refresh, showNotice]);

          const startRename = (s) => {
            setEditingSessionId(s.sessionId);
            setEditingAlias(s.alias || '');
            setEditingError('');
          };
          const cancelRename = () => {
            setEditingSessionId(null);
            setEditingAlias('');
            setEditingError('');
          };
          const commitRename = async (s) => {
            const nextAlias = editingAlias.trim();
            if (!nextAlias || nextAlias === s.alias) {
              cancelRename();
              return;
            }
            const face = readFace(ctx);
            if (!face) {
              setEditingError('桥接服务尚未就绪');
              return;
            }
            setBusy(true);
            setEditingError('');
            try {
              const res = unwrapRemote(await face.renameSessionAlias({ sessionId: s.sessionId, alias: nextAlias }));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) publishBridgeState(res);
              else await refresh();
              cancelRename();
              showNotice(`已重命名为 ${nextAlias}`);
            } catch (err) {
              setEditingError((err && err.message) || '重命名失败');
            } finally {
              setBusy(false);
            }
          };

          return {
            state,
            busy,
            notice,
            noticeIsErr,
            confirmAction,
            editingSessionId,
            editingAlias,
            editingError,
            setEditingAlias,
            composingRef,
            showNotice,
            armOrRunConfirm,
            refresh,
            runAction,
            startRename,
            cancelRename,
            commitRename,
          };
        }

        function renderGlobalSettingsRows(ctrl, { state, cdpInfo }) {
          const auxRouting = (cdpInfo && cdpInfo.auxRouting && typeof cdpInfo.auxRouting === 'object')
            ? cdpInfo.auxRouting
            : { mode: 'auto', provider: '', model: '' };
          const availableAuxModels = (cdpInfo && Array.isArray(cdpInfo.availableAuxModels)) ? cdpInfo.availableAuxModels : [];
          const autoAuxTarget = (cdpInfo && cdpInfo.autoAuxTarget) || '';
          const cdpProfileDir = (cdpInfo && cdpInfo.profileDir) ? cdpInfo.profileDir : 'localmcp-chrome-profile';
          const mcpUrl = (state && state.url) || 'http://127.0.0.1:19876/mcp';
          const mcpListening = Boolean(state && state.listening);

          const handleAuxModeChange = (nextMode) => {
            let nextProvider = '';
            let nextModel = '';
            if (nextMode === 'model') {
              if (auxRouting.provider && auxRouting.model) {
                nextProvider = auxRouting.provider;
                nextModel = auxRouting.model;
              } else if (availableAuxModels.length > 0) {
                nextProvider = availableAuxModels[0].provider;
                nextModel = availableAuxModels[0].model;
              }
            }
            ctrl.runAction(
              (f) => f.setAuxRouting({ mode: nextMode, provider: nextProvider, model: nextModel }),
              nextMode === 'auto'
                ? '后台任务：自动选其他 API 模型'
                : (nextMode === 'model'
                  ? '后台任务：已切换为指定模型'
                  : (nextMode === 'tab' ? '后台任务：独立临时网页标签页' : '后台任务：已关闭分流'))
            );
          };

          const handleAuxModelChange = (val) => {
            const sep = val.indexOf('::');
            if (sep <= 0) return;
            const provider = val.slice(0, sep);
            const model = val.slice(sep + 2);
            ctrl.runAction(
              (f) => f.setAuxRouting({ mode: 'model', provider, model }),
              `后台任务已锁定：${provider} / ${model}`
            );
          };

          return h(React.Fragment, null,
            h('div', { className: 'lmcp-setting-row' },
              h('div', { className: 'lmcp-setting-label' },
                h('span', { className: 'lmcp-setting-name' }, '后台任务分流'),
                h('span', { className: 'lmcp-meta' }, '自动标题、Timeline、摘要等后台插件请求不占用当前网页主对话')
              ),
              h('div', { className: 'lmcp-aux-controls' },
                h('select', {
                  className: 'lmcp-select',
                  value: auxRouting.mode || 'auto',
                  disabled: ctrl.busy,
                  'aria-label': '后台任务分流策略',
                  onChange: (e) => handleAuxModeChange(e.target.value),
                },
                  h('option', { value: 'auto' }, autoAuxTarget ? `自动 (${autoAuxTarget})` : '自动选其他 API 模型'),
                  h('option', { value: 'model', disabled: availableAuxModels.length === 0 }, '指定模型…'),
                  h('option', { value: 'tab' }, '独立临时网页标签页'),
                  h('option', { value: 'off' }, '关闭（安静跳过）')
                ),
                auxRouting.mode === 'model' && availableAuxModels.length > 0
                  ? h('select', {
                      className: 'lmcp-select',
                      value: (auxRouting.provider && auxRouting.model)
                        ? `${auxRouting.provider}::${auxRouting.model}`
                        : `${availableAuxModels[0].provider}::${availableAuxModels[0].model}`,
                      disabled: ctrl.busy,
                      'aria-label': '指定后台任务模型',
                      onChange: (e) => handleAuxModelChange(e.target.value),
                    },
                      availableAuxModels.map((m) => h('option', {
                        key: `${m.provider}::${m.model}`,
                        value: `${m.provider}::${m.model}`,
                      }, m.label || `${m.provider} / ${m.model}`))
                    )
                  : null
              )
            ),
            h('div', { className: 'lmcp-setting-row' },
              h('div', { className: 'lmcp-setting-label' },
                h('span', { className: 'lmcp-setting-name' },
                  '会话工具桥接 MCP ',
                  h('span', { className: `lmcp-badge ${mcpListening ? 'ok' : ''}` },
                    mcpListening ? `监听中 :${state.port} · ${state.toolCount || 0} 工具` : '未就绪'
                  )
                ),
                h('span', { className: 'lmcp-mono', title: mcpUrl }, mcpUrl),
                h('span', { className: 'lmcp-meta', title: BRIDGE_CONNECTOR_HINT }, BRIDGE_CONNECTOR_HINT)
              ),
              h('div', { className: 'lmcp-dock-right' },
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  onClick: async () => {
                    try {
                      await copyToClipboard(mcpUrl);
                      ctrl.showNotice('已复制桥接 MCP 地址');
                    } catch (_) { ctrl.showNotice('复制失败', true); }
                  },
                }, '复制地址'),
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: async () => {
                    const face = readFace(ctx);
                    if (!face) return;
                    try {
                      const data = unwrapRemote(await face.getToken());
                      await copyToClipboard(data.token);
                      ctrl.showNotice('已复制 Bearer Token');
                    } catch (_) { ctrl.showNotice('复制 Token 失败', true); }
                  },
                }, '复制 Token'),
                h('button', {
                  className: `lmcp-btn ${ctrl.confirmAction === 'rotate' ? 'danger-confirm' : 'ghost'}`,
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: () => ctrl.armOrRunConfirm('rotate', () => ctrl.runAction((f) => f.rotateToken(), '已轮换 Token，请同步更新公网网关上游配置')),
                }, ctrl.confirmAction === 'rotate' ? '确认轮换？' : '轮换')
              )
            ),
            h('div', { className: 'lmcp-setting-row' },
              h('div', { className: 'lmcp-setting-label' },
                h('span', { className: 'lmcp-setting-name' }, '独立浏览器配置目录'),
                h('span', { className: 'lmcp-mono', title: cdpProfileDir }, cdpProfileDir)
              ),
              h('div', { className: 'lmcp-dock-right' },
                h('button', {
                  className: 'lmcp-btn ghost',
                  type: 'button',
                  onClick: async () => {
                    try {
                      await copyToClipboard(cdpProfileDir);
                      ctrl.showNotice('已复制浏览器配置目录路径');
                    } catch (_) { ctrl.showNotice('复制失败', true); }
                  },
                }, '复制路径')
              )
            )
          );
        }

        function PluginBundleConfigPage(props) {
          if (props && props.view === 'summary') {
            return '配置独立调试浏览器、刷新 Gemini 网页模型、管理后台分流与会话工具桥接 MCP。';
          }
          const ctrl = useGlobalBridgeControls(5000);
          const state = ctrl.state;
          const cdpInfo = (state && state.cdp && typeof state.cdp === 'object') ? state.cdp : null;
          const browserStatus = (cdpInfo && cdpInfo.browserStatus) || 'disconnected';
          const browserConnected = browserStatus === 'connected' || browserStatus === 'busy';
          const browserBusy = browserStatus === 'busy';
          const browserNeedsLogin = browserStatus === 'needs_login';
          const models = (cdpInfo && Array.isArray(cdpInfo.models)) ? cdpInfo.models : [];
          const exposedSessions = (state && Array.isArray(state.exposedSessions)) ? state.exposedSessions : [];
          const exposedCount = exposedSessions.length;
          const recentCalls = (state && Array.isArray(state.recentCalls)) ? state.recentCalls : [];

          return h('div', { className: 'lmcp-config-page', 'aria-label': '「DSH 原生 Gemini Web 会话」全局设置' },
            ctrl.notice
              ? h('div', { className: `lmcp-config-notice-bar${ctrl.noticeIsErr ? ' err' : ''}`, role: 'status', 'aria-live': 'polite' }, ctrl.notice)
              : null,

            // Card 1: Browser & Web Models
            h('div', { className: 'lmcp-config-card' },
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' },
                    h('span', { className: `lmcp-dot ${browserBusy ? 'pulse' : (browserConnected ? 'ok' : (browserNeedsLogin ? 'warn' : ''))}` }),
                    '调试浏览器与网页模型'
                  ),
                  h('div', { className: 'lmcp-config-card-desc' },
                    browserConnected
                      ? (models.length > 0
                        ? `独立调试浏览器已连接（${cdpInfo.cdpUrl || ''}），已发现 ${models.length} 个网页模型。可直接在 DSH 模型选择器中选择 Gemini Web 开始对话。`
                        : `独立调试浏览器已连接（${cdpInfo.cdpUrl || ''}）。点击右侧「刷新模型」同步网页端可用模型，或直接选择「Gemini Web (跟随网页)」。`)
                      : (browserNeedsLogin
                        ? '独立调试浏览器已启动，请在浏览器窗口中登录 Google / Gemini 账号，登录完成后点击「刷新模型」。'
                        : '首次使用请先启动独立调试浏览器并登录 Gemini，之后在任意会话中选择 Gemini Web 模型即可原生对话。')
                  )
                ),
                h('div', { className: 'lmcp-dock-right' },
                  browserConnected
                    ? h('button', {
                        className: `lmcp-status-chip${browserBusy ? ' busy' : ''}`,
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.runAction((f) => f.launchCdpBrowser(), '调试浏览器已连接'),
                      },
                        h('span', { className: `lmcp-dot ${browserBusy ? 'pulse' : 'ok'}` }),
                        browserBusy ? '网页生成中' : '浏览器已连接'
                      )
                    : (browserNeedsLogin
                      ? h('button', {
                          className: 'lmcp-status-chip warn',
                          type: 'button',
                          disabled: ctrl.busy,
                          onClick: () => ctrl.runAction((f) => f.launchCdpBrowser(), '请在新窗口中登录 Google / Gemini'),
                        }, '去登录 Gemini')
                      : h('button', {
                          className: 'lmcp-btn primary',
                          type: 'button',
                          disabled: ctrl.busy,
                          onClick: () => ctrl.runAction((f) => f.launchCdpBrowser(), '独立调试浏览器已就绪'),
                        }, '启动浏览器')),
                  h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    disabled: ctrl.busy || browserBusy,
                    onClick: () => ctrl.runAction((f) => f.refreshCdpModels(), '已刷新网页模型列表'),
                  }, '刷新模型')
                )
              ),
              models.length > 0
                ? h('div', { className: 'lmcp-model-chips' },
                    models.map((m) => h('span', {
                      key: m.label,
                      className: `lmcp-model-chip${m.selected ? ' current' : ''}`,
                      title: m.description || m.label,
                    }, m.label, m.selected ? ' · 网页当前' : ''))
                  )
                : null
            ),

            // Card 2: Auxiliary Routing, MCP Bridge Credentials & Chrome Profile
            h('div', { className: 'lmcp-config-card' },
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' }, '全局设置与会话工具桥接'),
                  h('div', { className: 'lmcp-config-card-desc' }, '聊天与上下文同步仅需本机 Chrome；只有让 Gemini 网页端调用本机 DSH 工具时才需要发布下方 MCP 凭据。')
                )
              ),
              renderGlobalSettingsRows(ctrl, { state, cdpInfo })
            ),

            // Card 3: Active Bridged Sessions & Recent Tool Calls
            h('div', { className: 'lmcp-config-card' },
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' }, `已接入工具桥接的会话（${exposedCount}）`),
                  h('div', { className: 'lmcp-config-card-desc' }, '点击别名可原地改名，多会话共用连接器时通过 dsh_session 路由。对话内的同步、打开网页标签与分叉处理可在对话右上角「DSH 原生 Gemini Web 会话」按钮一键展开。')
                ),
                h('div', { className: 'lmcp-dock-right' },
                  exposedCount > 1
                    ? h('button', {
                        className: `lmcp-btn ${ctrl.confirmAction === 'clear' ? 'danger-confirm' : 'danger-ghost'}`,
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.armOrRunConfirm('clear', () => ctrl.runAction((f) => f.clearExposed(), '已清空活跃会话')),
                      }, ctrl.confirmAction === 'clear' ? '确认清空？' : '清空全部')
                    : null,
                  h('button', {
                    className: 'lmcp-btn ghost',
                    type: 'button',
                    disabled: ctrl.busy,
                    onClick: () => ctrl.refresh(),
                  }, '刷新')
                )
              ),
              exposedCount > 0
                ? h('div', { className: 'lmcp-sess-list' },
                    exposedSessions.map((s) => {
                      const isEditing = ctrl.editingSessionId === s.sessionId;
                      const activeLabel = formatLastActive(s.lastActiveAt);
                      const tailMeta = [activeLabel || null, `${s.toolCount} 工具`].filter(Boolean).join(' · ');
                      return h('div', { key: s.sessionId, className: `lmcp-sess-item${s.isDefault ? ' default' : ''}` },
                        h('div', { className: 'lmcp-sess-main' },
                          h('span', { className: 'lmcp-dot ok' }),
                          h('div', { className: 'lmcp-sess-text' },
                            h('div', { className: 'lmcp-sess-top' },
                              isEditing
                                ? h('input', {
                                    className: 'lmcp-alias-input',
                                    type: 'text',
                                    value: ctrl.editingAlias,
                                    autoFocus: true,
                                    disabled: ctrl.busy,
                                    'aria-label': `编辑会话别名 ${s.alias}`,
                                    onChange: (e) => ctrl.setEditingAlias(e.target.value),
                                    onCompositionStart: () => { ctrl.composingRef.current = true; },
                                    onCompositionEnd: () => { ctrl.composingRef.current = false; },
                                    onKeyDown: (e) => {
                                      if (ctrl.composingRef.current || (e.nativeEvent && e.nativeEvent.isComposing) || e.keyCode === 229) return;
                                      if (e.key === 'Enter') { e.preventDefault(); ctrl.commitRename(s); }
                                      else if (e.key === 'Escape') { e.preventDefault(); ctrl.cancelRename(); }
                                    },
                                    onBlur: () => ctrl.cancelRename(),
                                  })
                                : h('button', {
                                    className: 'lmcp-alias-chip lmcp-alias-btn',
                                    type: 'button',
                                    disabled: ctrl.busy,
                                    title: '点击修改别名（回车保存）',
                                    'aria-label': `修改别名 ${s.alias}`,
                                    onClick: () => ctrl.startRename(s),
                                  }, s.alias),
                              s.shortId ? h('span', { className: 'lmcp-sid-tag', title: `Session ID: ${s.sessionId}` }, `#${s.shortId}`) : null,
                              s.isDefault ? h('span', { className: 'lmcp-badge ok' }, '默认') : null,
                              s.remoteHost ? h('span', { className: 'lmcp-badge' }, `远程:${s.remoteHost}`) : null
                            ),
                            isEditing && ctrl.editingError ? h('div', { className: 'lmcp-alias-err', role: 'alert' }, ctrl.editingError) : null,
                            h('div', { className: 'lmcp-sess-sub', title: `${s.cwd || ''}${s.cwd ? ' · ' : ''}${s.sessionId}` },
                              h('span', { className: 'lmcp-sess-path' }, s.cwd || '(未知目录)'),
                              h('span', { className: 'lmcp-sess-tail' }, `· ${tailMeta}`)
                            )
                          )
                        ),
                        h('div', { className: 'lmcp-dock-right' },
                          !s.isDefault
                            ? h('button', {
                                className: 'lmcp-btn ghost',
                                type: 'button',
                                disabled: ctrl.busy,
                                onClick: () => ctrl.runAction((f) => f.setDefaultSession({ sessionId: s.sessionId }), `已将 ${s.alias} 设为默认会话`),
                              }, '设为默认')
                            : null,
                          h('button', {
                            className: 'lmcp-btn danger-ghost',
                            type: 'button',
                            disabled: ctrl.busy,
                            onClick: () => ctrl.runAction((f) => f.removeSession({ sessionId: s.sessionId }), `已移出 ${s.alias}`),
                          }, '移出')
                        )
                      );
                    })
                  )
                : h('div', { className: 'lmcp-tip' }, '暂无已接入会话。在任意会话中使用 Gemini Web 模型发消息，或运行 /gemini bind 后会自动出现在这里。'),
              recentCalls.length > 0
                ? h(React.Fragment, null,
                    h('div', { className: 'lmcp-config-divider' }),
                    h('div', { className: 'lmcp-section-head' },
                      h('span', { className: 'lmcp-section-title' }, '近期工具调用'),
                      h('button', {
                        className: 'lmcp-btn ghost',
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.runAction((f) => f.clearRecentCalls(), '已清空记录'),
                      }, '清空')
                    ),
                    h('div', { className: 'lmcp-calls' },
                      recentCalls.slice(0, 6).map((c) => h('div', { key: c.id, className: 'lmcp-call-item' },
                        h('div', { className: 'lmcp-call-left' },
                          c.sessionAlias ? h('span', { className: 'lmcp-alias-chip' }, c.sessionAlias) : null,
                          h('span', { className: 'lmcp-mono', title: `${c.tool} ${c.argsSummary}` }, `${c.tool} ${c.argsSummary}`)
                        ),
                        h('span', { className: 'lmcp-meta' }, `${c.status === 'running' ? '执行中…' : `${c.durationMs}ms · ${c.status}`}`)
                      ))
                    )
                  )
                : null
            )
          );
        }

        function ModelsFooterCard() {
          const ctrl = useGlobalBridgeControls(8000);
          const [showSettings, setShowSettings] = useState(false);
          const state = ctrl.state;
          const cdpInfo = (state && state.cdp && typeof state.cdp === 'object') ? state.cdp : null;
          const browserStatus = (cdpInfo && cdpInfo.browserStatus) || 'disconnected';
          const browserConnected = browserStatus === 'connected' || browserStatus === 'busy';
          const browserBusy = browserStatus === 'busy';
          const browserNeedsLogin = browserStatus === 'needs_login';
          const models = (cdpInfo && Array.isArray(cdpInfo.models)) ? cdpInfo.models : [];
          const currentModel = models.find((m) => m.selected);

          return h('div', { className: 'lmcp-models-footer-wrap' },
            h('div', { className: 'lmcp-config-card', 'aria-label': '「DSH 原生 Gemini Web 会话」模型设置' },
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' },
                    h('span', { className: `lmcp-dot ${browserBusy ? 'pulse' : (browserConnected ? 'ok' : (browserNeedsLogin ? 'warn' : ''))}` }),
                    'Gemini Web',
                    h('span', { className: 'lmcp-badge' }, 'DSH 原生会话')
                  ),
                  h('div', { className: 'lmcp-config-card-desc' },
                    browserConnected
                      ? (models.length > 0
                        ? `已连接调试浏览器 · ${models.length} 个网页模型可用${currentModel ? `（网页当前：${currentModel.label}）` : ''}`
                        : '已连接调试浏览器 · 点击「刷新模型」获取网页端模型列表')
                      : (browserNeedsLogin
                        ? '调试浏览器已启动，请在窗口中完成 Google / Gemini 登录'
                        : '启动独立调试浏览器登录 Gemini 后，即可在模型选择器中直接使用 Gemini Web')
                  )
                ),
                h('div', { className: 'lmcp-dock-right' },
                  browserConnected
                    ? h('button', {
                        className: `lmcp-status-chip${browserBusy ? ' busy' : ''}`,
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.runAction((f) => f.launchCdpBrowser(), '调试浏览器已连接'),
                      },
                        h('span', { className: `lmcp-dot ${browserBusy ? 'pulse' : 'ok'}` }),
                        browserBusy ? '生成中' : '已连接'
                      )
                    : (browserNeedsLogin
                      ? h('button', {
                          className: 'lmcp-status-chip warn',
                          type: 'button',
                          disabled: ctrl.busy,
                          onClick: () => ctrl.runAction((f) => f.launchCdpBrowser(), '请在新窗口中登录 Google / Gemini'),
                        }, '去登录')
                      : h('button', {
                          className: 'lmcp-btn primary',
                          type: 'button',
                          disabled: ctrl.busy,
                          onClick: () => ctrl.runAction((f) => f.launchCdpBrowser(), '独立调试浏览器已就绪'),
                        }, '启动浏览器')),
                  h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    disabled: ctrl.busy || browserBusy,
                    onClick: () => ctrl.runAction((f) => f.refreshCdpModels(), '已刷新网页模型列表'),
                  }, '刷新模型'),
                  h('button', {
                    className: 'lmcp-btn ghost',
                    type: 'button',
                    'aria-expanded': showSettings ? 'true' : 'false',
                    onClick: () => setShowSettings((v) => !v),
                  }, showSettings ? '收起配置' : '展开配置')
                )
              ),
              ctrl.notice
                ? h('div', { className: `lmcp-config-notice-bar${ctrl.noticeIsErr ? ' err' : ''}`, role: 'status', 'aria-live': 'polite' }, ctrl.notice)
                : null,
              showSettings
                ? h(React.Fragment, null,
                    h('div', { className: 'lmcp-config-divider' }),
                    renderGlobalSettingsRows(ctrl, { state, cdpInfo })
                  )
                : null
            )
          );
        }

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'localmcp-session-bridge',
          order: 35,
        }, BridgeDockWidget));

        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'localmcp-session-bridge-toggle',
          order: -2,
          label: '「DSH 原生 Gemini Web 会话」',
        }, BridgeHeaderToggle));

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
        }, PluginBundleConfigPage));

        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'gemini-web-native',
          order: 20,
          label: '「DSH 原生 Gemini Web 会话」',
        }, ModelsFooterCard));
      },
    };
  },
});
