// OAuth & Credentials view: authorized clients table with individual revoke,
// Owner Token & persistent Admin Token management, and OAuth TTL settings.

import { el, maskSecret, copyText, formatTime, saveStoredToken, createEffectBadge, bindDirtyForm } from '../api.js';

export function renderOAuthView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;

  // 1. Authorized clients table
  const clientsBody = el('div', { className: 'table-wrap' },
    el('div', { className: 'empty-state', text: '加载中…' })
  );

  async function loadClients() {
    try {
      const data = await ctx.api('GET', '/api/oauth/clients');
      const clients = (data && data.clients) || [];
      if (!clients.length) {
        clientsBody.replaceChildren(el('div', { className: 'empty-state', text: '暂无已授权的 OAuth 客户端。' }));
        return;
      }
      const table = el('table', { className: 'data-table' },
        el('thead', null,
          el('tr', null,
            el('th', { text: '客户端名称' }),
            el('th', { text: 'Client ID' }),
            el('th', { text: '回调地址' }),
            el('th', { text: '权限上限' }),
            el('th', { text: '有效令牌' }),
            el('th', { text: '授权时间' }),
            el('th', { className: 'col-right', text: '操作' })
          )
        ),
        el('tbody', null,
          clients.map((c) => {
            const maxModeSelect = el('select', {
              className: 'client-mode-select',
              title: '限制此客户端最高可使用的权限档位（不超过全局模式）',
              onChange: async () => {
                const nextMode = maxModeSelect.value === 'inherit' ? null : maxModeSelect.value;
                try {
                  await ctx.api('POST', '/api/oauth/client-mode', { clientId: c.client_id, maxMode: nextMode });
                  ctx.toast(`已更新 ${c.client_name} 权限上限`, 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                  loadClients();
                }
              },
            },
              el('option', { value: 'inherit', text: '跟随全局', selected: !c.maxMode ? 'selected' : null }),
              el('option', { value: 'readonly', text: '仅只读', selected: c.maxMode === 'readonly' ? 'selected' : null }),
              el('option', { value: 'write', text: '仅可写', selected: c.maxMode === 'write' ? 'selected' : null }),
              el('option', { value: 'full', text: '允许完整', selected: c.maxMode === 'full' ? 'selected' : null })
            );
            return el('tr', null,
              el('td', { text: c.client_name || '—' }),
              el('td', { className: 'mono cell-nowrap', text: c.client_id }),
              el('td', { className: 'mono cell-clip', title: (c.redirect_uris || []).join(', '), text: (c.redirect_uris || []).join(', ') || '—' }),
              el('td', { className: 'cell-nowrap' }, maxModeSelect),
              el('td', { className: 'cell-nowrap', text: `A:${c.activeAccessTokens} / R:${c.activeRefreshTokens}` }),
              el('td', { className: 'mono cell-nowrap', text: formatTime(c.issuedAt) }),
              el('td', { className: 'col-right' },
                el('button', {
                  className: 'btn danger-ghost sm',
                  type: 'button',
                  text: '吊销',
                  onClick: async () => {
                    const ok = await ctx.confirm(`吊销客户端「${c.client_name}」？`, '该客户端的所有 Access / Refresh Token 将立即失效。');
                    if (!ok) return;
                    try {
                      await ctx.api('POST', '/api/oauth/revoke-client', { clientId: c.client_id });
                      ctx.toast(`已吊销 ${c.client_name}`, 'ok');
                      await ctx.refresh();
                    } catch (err) {
                      ctx.toast(err.message, 'err');
                    }
                  },
                })
              )
            );
          })
        )
      );
      clientsBody.replaceChildren(table);
    } catch (err) {
      clientsBody.replaceChildren(el('div', { className: 'empty-state', text: `加载失败：${err.message}` }));
    }
  }

  const clientsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '已授权 OAuth 客户端' }),
        el('p', { className: 'card-desc', text: '切换客户端权限上限或点击吊销均立即生效，无需重启。' })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', {
          className: 'btn danger-ghost sm',
          type: 'button',
          text: '全部吊销',
          onClick: async () => {
            const ok = await ctx.confirm('确认吊销全部 OAuth 授权？', '所有已授权客户端与令牌将立即失效；Owner Token 不受影响。');
            if (!ok) return;
            try {
              const res = await ctx.api('POST', '/api/oauth/revoke-all', {});
              const c = (res && res.revoked) || {};
              ctx.toast(`已吊销 ${c.clients || 0} 个客户端`, 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
            }
          },
        })
      )
    ),
    clientsBody
  );

  // 2. Owner Token & Admin Token (strictly equal height 2-col grid)
  let ownerRevealed = false;
  const ownerInput = el('input', { type: 'text', className: 'mono', readOnly: true, value: maskSecret(st.ownerToken) });
  const btnRevealOwner = el('button', {
    className: 'btn',
    type: 'button',
    text: '显示',
    onClick: () => {
      ownerRevealed = !ownerRevealed;
      ownerInput.value = ownerRevealed ? (st.ownerToken || '') : maskSecret(st.ownerToken);
      btnRevealOwner.textContent = ownerRevealed ? '隐藏' : '显示';
    },
  });

  const ownerCard = el('div', { className: 'card stack' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: 'Workspace Owner Token' }),
        el('p', { className: 'card-desc', text: '保存于 owner-token.txt，用于 OAuth 同意页校验与直接 Bearer 鉴权。' })
      )
    ),
    el('div', { className: 'field' },
      el('div', { className: 'input-group' },
        ownerInput,
        btnRevealOwner,
        el('button', {
          className: 'btn primary',
          type: 'button',
          text: '复制',
          onClick: () => copyText(st.ownerToken, ctx.toast, '已复制完整 Owner Token'),
        })
      )
    ),
    el('div', { className: 'btn-row' },
      el('button', {
        className: 'btn sm',
        type: 'button',
        text: '重新生成',
        onClick: async () => {
          const ok = await ctx.confirm('重新生成 Owner Token？', '旧令牌立即失效，新令牌写入 owner-token.txt 并立即生效。');
          if (!ok) return;
          try {
            await ctx.api('POST', '/api/tokens/rotate-owner', { revokeOAuth: false });
            ctx.toast('已生成新的 Owner Token', 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      }),
      el('button', {
        className: 'btn danger-ghost sm',
        type: 'button',
        text: '重置并吊销全部 OAuth',
        onClick: async () => {
          const ok = await ctx.confirm('重置 Owner Token 并吊销全部 OAuth？', '所有现有客户端和旧令牌将立即断开。');
          if (!ok) return;
          try {
            await ctx.api('POST', '/api/tokens/rotate-owner', { revokeOAuth: true });
            ctx.toast('已重置 Owner Token 并吊销全部 OAuth', 'warn');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      })
    )
  );

  const adminCard = el('div', { className: 'card stack' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '本地 Admin Token' }),
        el('p', { className: 'card-desc', text: '保存于 admin-token.txt（0600），仅用于本机管理后台鉴权。' })
      )
    ),
    el('p', { className: 'muted-sm', text: `当前浏览器已缓存该令牌，可直接收藏 http://127.0.0.1:${st.panelPort}/panel 免密进入。` }),
    el('div', { className: 'btn-row' },
      el('button', {
        className: 'btn danger-ghost sm',
        type: 'button',
        text: '重置 Admin Token',
        onClick: async () => {
          const ok = await ctx.confirm('确认重置 Admin Token？', '重置后将更新 admin-token.txt 与 runtime.json，当前页面自动切换为新令牌。');
          if (!ok) return;
          try {
            const res = await ctx.api('POST', '/api/tokens/rotate-admin', {});
            if (res && res.adminToken) saveStoredToken(res.adminToken);
            ctx.toast('Admin Token 已重置', 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
      })
    )
  );

  const tokensGrid = el('section', { className: 'grid-2-equal' }, ownerCard, adminCard);

  // 3. OAuth TTLs (strict 3-col grid with zero drift)
  const accessTtlInput = el('input', { id: 'cfgAccessTtl', type: 'number', min: 60, max: 2592000, value: cfg.oauth.accessTokenTtlSec });
  const refreshTtlInput = el('input', { id: 'cfgRefreshTtl', type: 'number', min: 300, max: 31536000, value: cfg.oauth.refreshTokenTtlSec });
  const authCodeTtlInput = el('input', { id: 'cfgAuthCodeTtl', type: 'number', min: 30, max: 600, value: cfg.oauth.authCodeTtlSec });

  const btnSaveTtl = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存有效期',
    onClick: async () => {
      try {
        await ctx.api('POST', '/api/config', {
          oauth: {
            accessTokenTtlSec: Number(accessTtlInput.value),
            refreshTokenTtlSec: Number(refreshTtlInput.value),
            authCodeTtlSec: Number(authCodeTtlInput.value),
          },
        });
        ctx.toast('OAuth 有效期已保存并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const ttlHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [accessTtlInput, refreshTtlInput, authCodeTtlInput],
    getSnapshot: () => ({ a: Number(accessTtlInput.value), r: Number(refreshTtlInput.value), c: Number(authCodeTtlInput.value) }),
    buttons: [btnSaveTtl],
    hintEl: ttlHint,
    cleanText: '默认：Access 3600s · Refresh 2592000s (30天) · Code 120s',
    dirtyText: '有效期已修改，点击保存后立即生效',
  });

  const ttlCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: 'OAuth 令牌有效期' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '保存后立即生效，作用于后续新签发的授权码与令牌。' })
      )
    ),
    el('div', { className: 'grid-3' },
      el('div', { className: 'field' }, el('label', { for: 'cfgAccessTtl', text: 'Access Token（秒）' }), accessTtlInput),
      el('div', { className: 'field' }, el('label', { for: 'cfgRefreshTtl', text: 'Refresh Token（秒）' }), refreshTtlInput),
      el('div', { className: 'field' }, el('label', { for: 'cfgAuthCodeTtl', text: '授权码有效期（秒）' }), authCodeTtlInput)
    ),
    el('div', { className: 'card-foot' },
      ttlHint,
      btnSaveTtl
    )
  );

  root.replaceChildren(clientsCard, tokensGrid, ttlCard);
  loadClients();
}
