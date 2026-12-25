// DeepSeek Harness Client UI plugin: LocalMCP Session Bridge dock widget.
// Zero-build ESM browser module using React from DSH's browser module table and official --dsw-alias-* theme tokens.

window.__ModuleLoader__.load({
  id: 'localmcp-dsh-session-bridge',
  factory(require) {
    const React = require('react');
    const { useState, useEffect, useCallback } = React;
    const h = React.createElement;

    const PACKAGE_NAME = 'localmcp-dsh-session-bridge';
    const REMOTE_SERVICE_NAME = 'localmcpBridge';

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

    const DESCRIPTORS = [
      makeUnary('getState', false),
      makeUnary('getToken', false),
      makeUnary('bindSession', true),
      makeUnary('setAutoMode', false),
      makeUnary('unbind', false),
      makeUnary('rotateToken', false),
      makeUnary('clearRecentCalls', false),
    ];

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
  padding: 4px 8px 4px 12px;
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
  gap: 8px;
  min-width: 0;
}
.lmcp-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-state-idle-primary, #888);
}
.lmcp-dot.ok { background: var(--dsw-alias-state-success-primary, #16a34a); }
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
  border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.32));
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-primary, inherit);
  border-radius: 8px;
  padding: 2px 9px;
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}
@media (hover: hover) {
  .lmcp-btn:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.1));
  }
}
.lmcp-btn:active:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-active, rgba(128,128,128,0.16));
}
.lmcp-dock-wrap button:focus-visible {
  outline: 2px solid var(--dsw-alias-link, #2563eb);
  outline-offset: 2px;
}
.lmcp-btn.primary {
  background: var(--dsw-alias-brand-primary, #2563eb);
  border-color: var(--dsw-alias-brand-primary, #2563eb);
  color: #fff;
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
@media (prefers-reduced-motion: reduce) {
  .lmcp-dock-highlight, .lmcp-btn { transition: none !important; }
}
.lmcp-panel {
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2));
  padding: 8px 12px 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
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
  font-size: 11px;
}
.lmcp-calls {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 140px;
  overflow-y: auto;
  padding-top: 4px;
  border-top: 1px dashed var(--dsw-alias-border-l1, rgba(128,128,128,0.2));
}
.lmcp-call-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}
.lmcp-notice {
  font-size: 11px;
  color: var(--dsw-alias-brand-primary, #2563eb);
}
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        const mountListeners = new Set();
        const notifyMounted = () => {
          for (const fn of mountListeners) {
            try { fn(); } catch (_) {}
          }
        };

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
          const [expanded, setExpanded] = useState(false);
          const [state, setState] = useState(null);
          const [busy, setBusy] = useState(false);
          const [notice, setNotice] = useState('');

          const showNotice = useCallback((msg) => {
            setNotice(msg);
            setTimeout(() => { setNotice((prev) => (prev === msg ? '' : prev)); }, 2600);
          }, []);

          const refresh = useCallback(async () => {
            const face = readFace(ctx);
            if (!face) return;
            try {
              const data = unwrapRemote(await face.getState());
              if (data) setState(data);
            } catch (_) { /* ignore transient disconnect */ }
          }, []);

          useEffect(() => {
            refresh();
            mountListeners.add(refresh);
            const timer = setInterval(refresh, expanded ? 2500 : 8000);
            return () => {
              mountListeners.delete(refresh);
              clearInterval(timer);
            };
          }, [refresh, expanded, currentSessionId]);

          const runAction = useCallback(async (fn, okMsg) => {
            const face = readFace(ctx);
            if (!face) {
              showNotice('桥接服务尚未就绪');
              return;
            }
            setBusy(true);
            try {
              const res = unwrapRemote(await fn(face));
              if (res && typeof res === 'object' && 'bindingMode' in res) setState(res);
              else await refresh();
              if (okMsg) showNotice(okMsg);
            } catch (err) {
              showNotice((err && err.message) || '操作失败');
            } finally {
              setBusy(false);
            }
          }, [refresh, showNotice]);

          const isBoundHere = Boolean(state && currentSessionId && state.activeSessionId === currentSessionId);
          const isPinnedHere = Boolean(state && state.bindingMode === 'pinned' && currentSessionId && state.pinnedSessionId === currentSessionId);

          let dotCls = 'lmcp-dot';
          let statusLabel = 'LocalMCP 桥接未就绪';
          if (state) {
            if (!state.listening) {
              dotCls = 'lmcp-dot err';
              statusLabel = `监听失败 :${state.port}`;
            } else if (state.bindingMode === 'unbound') {
              dotCls = 'lmcp-dot';
              statusLabel = `已解绑暂停 · :${state.port}`;
            } else if (isBoundHere) {
              dotCls = 'lmcp-dot ok';
              statusLabel = `${isPinnedHere ? '已锁定本会话' : '自动绑定本会话'} · ${state.toolCount} 工具`;
            } else if (state.activeSessionId) {
              dotCls = 'lmcp-dot warn';
              statusLabel = `当前绑定其他会话 (${state.activeSessionId.slice(0, 8)})`;
            } else {
              dotCls = 'lmcp-dot warn';
              statusLabel = `等待绑定会话 · :${state.port}`;
            }
          }

          return h('section', { className: 'lmcp-dock-wrap', 'aria-label': 'LocalMCP 桥接' },
            h('style', null, WIDGET_CSS),
            h('div', { className: 'lmcp-dock-card' },
            h('div', {
              className: 'lmcp-dock-bar',
              onClick: () => setExpanded((v) => !v),
            },
              h('span', { className: 'lmcp-dock-highlight', 'aria-hidden': true }),
              h('div', { className: 'lmcp-dock-left' },
                h('span', { className: dotCls }),
                h('span', { className: 'lmcp-title' }, 'LocalMCP 桥接'),
                h('span', { className: 'lmcp-meta' }, statusLabel),
                notice ? h('span', { className: 'lmcp-notice' }, `· ${notice}`) : null
              ),
              h('div', {
                className: 'lmcp-dock-right',
                onClick: (e) => e.stopPropagation(),
              },
                currentSessionId && !isPinnedHere
                  ? h('button', {
                      className: 'lmcp-btn primary',
                      type: 'button',
                      disabled: busy,
                      onClick: () => runAction((f) => f.bindSession({ sessionId: currentSessionId }), '已绑定到本会话'),
                    }, '绑定本会话')
                  : null,
                isPinnedHere
                  ? h('button', {
                      className: 'lmcp-btn',
                      type: 'button',
                      disabled: busy,
                      onClick: () => runAction((f) => f.unbind(), '已解绑暂停'),
                    }, '解绑暂停')
                  : null,
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  onClick: () => setExpanded((v) => !v),
                }, expanded ? '收起' : '详情')
              )
            ),
            expanded && state
              ? h('div', { className: 'lmcp-panel' },
                  h('div', { className: 'lmcp-row' },
                    h('span', { className: 'lmcp-mono' }, `上游 MCP: ${state.url}`),
                    h('div', { className: 'lmcp-dock-right' },
                      h('button', {
                        className: 'lmcp-btn',
                        type: 'button',
                        onClick: async () => {
                          try {
                            await copyToClipboard(state.url);
                            showNotice('已复制上游 URL');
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
                        className: 'lmcp-btn',
                        type: 'button',
                        disabled: busy,
                        onClick: () => runAction((f) => f.rotateToken(), '已轮换 Token'),
                      }, '轮换 Token')
                    )
                  ),
                  h('div', { className: 'lmcp-row' },
                    h('span', { className: 'lmcp-meta' },
                      `模式：${state.bindingMode === 'pinned' ? '锁定指定会话' : (state.bindingMode === 'auto' ? '自动跟随最新会话' : '已暂停')}` +
                      (state.activeCwd ? ` · 目录：${state.activeCwd}` : '')
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      state.bindingMode !== 'auto'
                        ? h('button', {
                            className: 'lmcp-btn',
                            type: 'button',
                            disabled: busy,
                            onClick: () => runAction((f) => f.setAutoMode(), '已切为自动跟随'),
                          }, '自动跟随')
                        : null,
                      state.bindingMode !== 'unbound' && !isPinnedHere
                        ? h('button', {
                            className: 'lmcp-btn',
                            type: 'button',
                            disabled: busy,
                            onClick: () => runAction((f) => f.unbind(), '已暂停暴露'),
                          }, '解绑暂停')
                        : null,
                      h('button', {
                        className: 'lmcp-btn',
                        type: 'button',
                        disabled: busy,
                        onClick: () => refresh(),
                      }, '刷新')
                    )
                  ),
                  h('div', { className: 'lmcp-calls' },
                    (state.recentCalls && state.recentCalls.length > 0)
                      ? state.recentCalls.slice(0, 8).map((c) => h('div', { key: c.id, className: 'lmcp-call-item' },
                          h('span', { className: 'lmcp-mono' }, `${c.tool} ${c.argsSummary}`),
                          h('span', { className: 'lmcp-meta' }, `${c.status === 'running' ? '执行中…' : `${c.durationMs}ms · ${c.status}`}`)
                        ))
                      : h('div', { className: 'lmcp-meta' }, '暂无外部 MCP 工具调用记录。请在 LocalMCP 管理后台「内核与工具」中接入上述地址。')
                  )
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
      },
    };
  },
});
