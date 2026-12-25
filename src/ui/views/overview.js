// Overview Dashboard view: service control, public MCP access card, Web AI connectors & starter prompt,
// interactive mode/TTL & workspace quick-switch cards, and live expandable audit preview.

import {
  el,
  createChevronButton,
  maskSecret,
  copyText,
  formatDuration,
  formatTime,
  formatRemaining,
  providerLabel,
  renderDiffBlock,
} from '../api.js';
import { buildClientExportJson } from '../mcp-json.js';

let activeAuditListener = null;
let overviewSlotsExpanded = false;

export function renderOverviewView(root, ctx) {
  if (activeAuditListener) {
    window.removeEventListener('localmcp:audit', activeAuditListener);
    activeAuditListener = null;
  }

  const st = ctx.status;
  const mcp = st.mcp || {};
  const running = mcp.running === true;
  const paused = running && mcp.paused === true;
  const tunnel = st.tunnel || {};
  const cfg = st.config || {};
  const pubCfg = cfg.publishing || {};

  const publicMcpUrl = tunnel.publicMcpUrl
    || (pubCfg.publicBaseUrl ? `${pubCfg.publicBaseUrl.replace(/\/+$/, '')}/mcp` : '');

  const stateBadge = running
    ? el('span', { className: paused ? 'pill warn' : 'pill ok', text: paused ? '已暂停（隧道在线）' : '运行中' })
    : (mcp.state === 'error'
      ? el('span', { className: 'pill danger', text: '启动失败' })
      : el('span', { className: 'pill', text: '已停止' }));

  const actions = el('div', { className: 'card-head-actions' },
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

  // Quick onboarding hint when external FRP is chosen without publicBaseUrl
  const onboardingBanner = (pubCfg.provider === 'external' && !publicMcpUrl)
    ? el('div', { className: 'banner info banner-inline' },
        el('div', { className: 'banner-body' },
          el('strong', { text: '首次接入向导：' }),
          el('span', { text: '尚未配置外部公网地址。你可以一键启用零配置免费隧道立即体验，或前往配置自有域名 / Tailscale Funnel。' })
        ),
        el('div', { className: 'btn-row' },
          el('button', {
            className: 'btn primary sm',
            type: 'button',
            text: '一键启用免费隧道并启动',
            onClick: async () => {
              try {
                await ctx.api('POST', '/api/config', { publishing: { provider: 'auto' } });
                await ctx.controlMcp(running ? 'restart' : 'start');
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            },
          })
        ))
    : null;

  const connectorBar = el('div', { className: 'connector-bar' },
    el('div', { className: 'btn-row' },
      el('span', { className: 'muted-sm', text: '网页 AI 连接器直达：' }),
      el('a', { className: 'btn sm', href: 'https://gemini.google.com/customize/connectors', target: '_blank', rel: 'noopener noreferrer', text: 'Gemini' }),
      el('a', { className: 'btn sm', href: 'https://claude.ai/settings/connectors', target: '_blank', rel: 'noopener noreferrer', text: 'Claude' }),
      el('a', { className: 'btn sm', href: 'https://chatgpt.com/#settings/Connectors', target: '_blank', rel: 'noopener noreferrer', text: 'ChatGPT' })
    ),
    el('button', {
      id: 'btnCopyStarterPrompt',
      className: 'btn sm',
      type: 'button',
      text: '复制 AI 开场提示词',
      onClick: async () => {
        try {
          const data = await ctx.api('GET', '/api/starter-prompt');
          if (data && data.prompt) {
            await copyText(data.prompt, ctx.toast, '已复制网页 AI 开场引导词，直接粘贴到对话框即可');
          }
        } catch (err) {
          ctx.toast(err.message, 'err');
        }
      },
    }),
    el('button', {
      id: 'btnExportClientJson',
      className: 'btn sm',
      type: 'button',
      text: '导出客户端 JSON',
      disabled: !(publicMcpUrl || (mcp && mcp.endpointUrl)),
      onClick: () => {
        const targetUrl = publicMcpUrl || (mcp && mcp.endpointUrl) || '';
        if (!targetUrl) return;
        const snippet = buildClientExportJson('localmcp', targetUrl);
        copyText(snippet, ctx.toast, '已复制 mcpServers JSON（可直接粘贴到 Cursor / Claude Desktop 等客户端）');
      },
    })
  );

  const slotsList = Array.isArray(st.slots) ? st.slots : [];
  let slotsStrip = null;
  if (slotsList.length > 0) {
    const enabledCount = slotsList.filter((s) => s.enabled !== false).length;
    const listEl = el('div', { className: 'overview-slots-list', hidden: !overviewSlotsExpanded },
      slotsList.map((slot) => {
              const url = slot.publicMcpUrl || slot.localMcpUrl || slot.routePath;
              const scopeText = slot.publicMcpUrl ? '公网' : (slot.localMcpUrl ? '本机' : '路由');
              const dotCls = slot.enabled === false
                ? 'slot-dot'
                : (slot.connected ? 'slot-dot ok' : (running ? 'slot-dot warn' : 'slot-dot'));
              return el('div', { className: 'overview-slot-row' },
                el('div', { className: 'btn-row' },
                  el('span', { className: dotCls }),
                  el('span', { className: 'slot-label', text: slot.label }),
                  el('span', { className: 'slot-route-chip', text: slot.routePath }),
                  el('span', { className: slot.publicMcpUrl ? 'pill ok' : 'pill', text: scopeText })
                ),
                el('div', { className: 'btn-row' },
                  el('span', { className: 'overview-slot-url', title: url, text: url }),
                  el('button', {
                    className: 'btn sm',
                    type: 'button',
                    text: '复制',
                    onClick: () => copyText(url, ctx.toast, `已复制插槽地址：${url}`),
                  })
                )
              );
      })
    );
    const overviewChevron = createChevronButton({
      expanded: overviewSlotsExpanded,
      label: overviewSlotsExpanded ? '收起并行插槽' : '展开并行插槽',
    });
    const toggleOverviewSlots = () => {
      overviewSlotsExpanded = !overviewSlotsExpanded;
      listEl.hidden = !overviewSlotsExpanded;
      overviewChevron.classList.toggle('is-open', overviewSlotsExpanded);
      overviewChevron.setAttribute('aria-expanded', overviewSlotsExpanded ? 'true' : 'false');
      const lbl = overviewSlotsExpanded ? '收起并行插槽' : '展开并行插槽';
      overviewChevron.title = lbl;
      overviewChevron.setAttribute('aria-label', lbl);
    };
    overviewChevron.addEventListener('click', toggleOverviewSlots);
    slotsStrip = el('div', { className: 'overview-slots-box' },
      el('div', { className: 'overview-slots-head', onClick: toggleOverviewSlots },
        el('div', { className: 'btn-row' },
          el('span', { className: 'slot-label', text: '并行路由插槽' }),
          el('span', { className: 'pill', text: `${enabledCount}/${slotsList.length} 已启用` })
        ),
        el('div', { className: 'btn-row', onClick: (e) => e.stopPropagation() },
          el('button', {
            className: 'btn sm',
            type: 'button',
            text: '管理插槽',
            onClick: () => ctx.navigate('workspace'),
          }),
          overviewChevron
        )
      ),
      listEl
    );
  } else {
    slotsStrip = el('div', { className: 'overview-slots-box' },
      el('div', { className: 'overview-slots-head' },
        el('div', { className: 'btn-row' },
          el('span', { className: 'slot-label', text: '多插槽 MCP 网关' }),
          el('span', { className: 'muted-sm', text: '可在同一条公网隧道下按 /r/<slot>/mcp 并行挂载任意本地 Stdio / HTTP MCP' })
        ),
        el('div', { className: 'btn-row' },
          el('button', {
            className: 'btn sm',
            type: 'button',
            text: '导入 mcpServers / 挂载外部 MCP',
            onClick: () => ctx.navigate('workspace'),
          })
        )
      )
    );
  }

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
      onboardingBanner,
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
          el('div', { className: 'hint', text: '本机浏览器授权时可直接在本页顶部横幅「一键批准」，也可手动复制此 48 位令牌。' })
        )
      ),
      slotsStrip,
      connectorBar
    )
  );

  // Risk banner (only shown when a protection is lowered or workspace is broad)
  const kernelCfg = cfg.kernel || { type: 'builtin', gateway: {} };
  const isExternalKernel = kernelCfg.type && kernelCfg.type !== 'builtin';
  const kInfo = st.kernel || {};
  const risks = [];
  if (!isExternalKernel) {
    if (st.mode === 'full') risks.push('完整模式已开启（允许执行本机命令）');
    if (!st.sandboxEnabled) risks.push('路径沙箱已临时关闭（重启管理后台后自动恢复）');
    if (!st.sensitiveFilter) risks.push('敏感路径过滤已临时关闭（重启管理后台后自动恢复）');
    if (st.workspaceWarning) risks.push(st.workspaceWarning);
    if (st.elevationExpiresAt && st.elevationExpiresAt > Date.now()) {
      risks.push(`临时放权倒计时：剩余 ${formatRemaining(st.elevationExpiresAt)} 自动恢复只读与安全保护`);
    }
  } else if (running && !kInfo.connected && kInfo.lastError) {
    risks.push(`外部 ${kernelCfg.type.toUpperCase()} 内核未连通：${kInfo.lastError}`);
  }
  const extAnnotationMode = (kernelCfg.gateway && kernelCfg.gateway.annotationMode) || 'upstream';
  const extReadOnlyOn = Boolean(kernelCfg.gateway && kernelCfg.gateway.readOnlyOnly);
  if (isExternalKernel && extAnnotationMode === 'force_readonly_hint' && !extReadOnlyOn) {
    risks.push('客户端注解策略为「强制全部只读」（网页 AI 可能免确认直接调用写操作）');
  }
  if (cfg.mcp && cfg.mcp.authEnabled === false) risks.push('MCP 认证已关闭');

  const riskBanner = risks.length > 0
    ? el('div', { className: 'banner warn banner-inline' },
        el('div', { className: 'banner-body' },
          el('strong', { text: '安全提示：' }),
          el('span', { text: risks.join(' · ') })
        ),
        el('button', { className: 'btn sm', type: 'button', text: '安全设置', onClick: () => ctx.navigate('security') }))
    : null;

  // Interactive Metrics Row
  const oauthSummary = st.oauthSummary || { clientCount: 0, accessTokenCount: 0, refreshTokenCount: 0 };
  const wsName = (st.workspaceRoot || '').split(/[\\/]/).filter(Boolean).pop() || st.workspaceRoot || '—';

  const ttlSelect = el('select', { className: 'stat-select', title: '切换到可写/完整模式时的自动回退定时' },
    el('option', { value: '0', text: '长期生效' }),
    el('option', { value: '15', text: '临时 15 分钟' }),
    el('option', { value: '30', text: '临时 30 分钟' }),
    el('option', { value: '60', text: '临时 60 分钟' })
  );

  async function quickSetMode(targetMode) {
    if (targetMode === st.mode && Number(ttlSelect.value) === 0) return;
    if (targetMode === 'full') {
      const ok = await ctx.confirm('确认切换至完整模式？', '完整模式下网页 AI 可以通过 run_command 以当前系统用户身份执行任意命令。');
      if (!ok) return;
    }
    const ttlMinutes = Number(ttlSelect.value) || undefined;
    try {
      await ctx.api('POST', '/api/mode', { mode: targetMode, ...(ttlMinutes && targetMode !== 'readonly' ? { ttlMinutes } : {}) });
      ctx.toast(ttlMinutes && targetMode !== 'readonly'
        ? `已临时切换为 ${targetMode} 模式（${ttlMinutes} 分钟后自动回退）`
        : `权限模式已切换为 ${targetMode}`, 'ok');
      await ctx.refresh();
    } catch (err) {
      ctx.toast(err.message, 'err');
    }
  }

  const presets = (cfg.workspace && cfg.workspace.presets) || [];
  const allWsOptions = Array.from(new Set([st.workspaceRoot, ...presets].filter(Boolean)));
  const wsQuickSelect = el('select', {
    className: 'stat-select mono',
    title: '快捷切换常用工作区',
    onChange: async () => {
      const next = wsQuickSelect.value;
      if (!next || next === st.workspaceRoot) return;
      try {
        await ctx.api('POST', '/api/workspace', { workspace: next });
        ctx.toast('工作区已切换并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  }, ...allWsOptions.map((p) => {
    const label = p.split(/[\\/]/).filter(Boolean).pop() || p;
    return el('option', { value: p, text: label, selected: p === st.workspaceRoot ? 'selected' : null });
  }));

  const extApprovalLabel = (m) => (m === 'all' ? '全部审批' : (m === 'non_readonly' ? '非只读审批' : '委派上游'));
  const extAnnotationLabel = (m) => (m === 'force_readonly_hint' ? '强制全部只读' : (m === 'relax_non_destructive' ? '放宽非破坏性' : '透传上游'));
  const extAllowCount = Array.isArray(kernelCfg.gateway && kernelCfg.gateway.readOnlyHintTools)
    ? kernelCfg.gateway.readOnlyHintTools.length
    : 0;

  const statCard2 = isExternalKernel
    ? el('div', { className: 'stat-card' },
        el('div', { className: 'stat-label', text: `外部内核 · 可用 ${(st.tools || []).length}/${(st.toolCatalog || []).length} 工具` }),
        el('div', { className: 'stat-inline-row' },
          el('span', {
            className: !running ? 'pill' : (kInfo.connected ? 'pill ok' : 'pill warn'),
            text: !running ? 'MCP 未启动' : (kInfo.connected ? '上游已连接' : '上游未连通'),
          }),
          el('button', {
            className: 'btn sm',
            type: 'button',
            disabled: !running || st.kernelType === 'builtin',
            text: '刷新工具',
            onClick: async () => {
              try {
                await ctx.api('POST', '/api/kernel/refresh', {});
                ctx.toast('已刷新上游工具清单', 'ok');
                await ctx.refresh();
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            },
          })
        ),
        el('div', { className: 'stat-inline-row' },
          el('button', {
            className: `btn sm${extReadOnlyOn ? ' primary' : ''}`,
            type: 'button',
            text: extReadOnlyOn ? '只读护栏：已开' : '只读护栏：关',
            onClick: async () => {
              try {
                await ctx.api('POST', '/api/config', { kernel: { gateway: { readOnlyOnly: !extReadOnlyOn } } });
                ctx.toast(`协议级只读护栏已${!extReadOnlyOn ? '开启' : '关闭'}`, 'ok');
                await ctx.refresh();
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            },
          }),
          el('button', {
            className: 'btn sm',
            type: 'button',
            text: '注解策略',
            onClick: () => ctx.navigate('security'),
          })
        )
      )
    : el('div', { className: 'stat-card' },
        el('div', { className: 'stat-label', text: `权限模式 · 启用 ${(st.tools || []).length}/${(st.allToolNames || []).length || 14} 工具` }),
        el('div', { className: 'mode-seg' },
          ['readonly', 'write', 'full'].map((m) => el('button', {
            type: 'button',
            className: `mode-seg-btn${st.mode === m ? ` active${m === 'full' ? ' danger' : (m === 'write' ? ' warn' : '')}` : ''}`,
            text: m === 'readonly' ? '只读' : (m === 'write' ? '可写' : '完整'),
            onClick: () => quickSetMode(m),
          }))
        ),
        el('div', { className: 'stat-inline-row' }, ttlSelect)
      );

  const statCard3 = isExternalKernel
    ? el('div', { className: 'stat-card' },
        el('div', { className: 'stat-label', text: `上游 MCP（${kernelCfg.type.toUpperCase()}）` }),
        el('div', { className: 'stat-inline-row' },
          el('span', { className: 'mono cell-clip', text: (kInfo.serverInfo && kInfo.serverInfo.name) || kernelCfg.type.toUpperCase() }),
          el('button', { className: 'btn sm', type: 'button', text: '切换内核', onClick: () => ctx.navigate('workspace') })
        ),
        el('div', { className: 'stat-sub mono', title: kInfo.endpoint || '', text: kInfo.endpoint || '未填写上游地址' })
      )
    : el('div', { className: 'stat-card' },
        el('div', { className: 'stat-label', text: '当前工作区（快切）' }),
        el('div', { className: 'stat-inline-row' },
          wsQuickSelect,
          el('button', {
            className: 'btn sm',
            type: 'button',
            text: '浏览',
            onClick: () => ctx.openFolderPicker({
              initialPath: st.workspaceRoot,
              onSelect: async (chosen) => {
                try {
                  await ctx.api('POST', '/api/workspace', { workspace: chosen });
                  ctx.toast('工作区已切换并立即生效', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            }),
          })
        ),
        el('div', { className: 'stat-sub mono', title: st.workspaceRoot, text: st.workspaceRoot || wsName })
      );

  const metrics = el('section', { className: 'grid-4' },
    el('div', { className: 'stat-card' },
      el('div', { className: 'stat-label', text: '端口（MCP / 管理后台）' }),
      el('div', { className: 'stat-value mono', text: `${running ? mcp.port : (cfg.mcp ? cfg.mcp.port : 8766)} / ${st.panelPort}` }),
      el('div', { className: 'stat-sub', text: running ? `已连接客户端 ${mcp.activeSessions || 0}${paused ? ' · 已暂停' : ''}` : 'MCP 未启动' })
    ),
    statCard2,
    statCard3,
    el('div', { className: 'stat-card' },
      el('div', { className: 'stat-label', text: 'OAuth 客户端 / 审批' }),
      el('div', { className: 'stat-value', text: `${oauthSummary.clientCount}` }),
      el('div', {
        className: 'stat-sub',
        text: isExternalKernel
          ? `审批：${extApprovalLabel(kernelCfg.gateway && kernelCfg.gateway.approvalMode)} · 注解：${extAnnotationLabel(extAnnotationMode)}${extAllowCount > 0 ? ` (+${extAllowCount})` : ''}`
          : `审批：${cfg.workspace && cfg.workspace.requireApproval !== 'off' ? cfg.workspace.requireApproval : '直通'} · 快照：${cfg.workspace && cfg.workspace.snapshotsEnabled !== false ? '开' : '关'}`,
      })
    )
  );

  // Recent audit card with expandable diff + rollback + live updates
  const auditBody = el('div', { className: 'table-wrap' },
    el('div', { className: 'empty-state', text: '加载中…' })
  );
  const recentCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '近期工具调用' }),
        el('p', { className: 'card-desc', text: '实时展示最近 8 条工具调用；点击任意记录可展开代码 Diff、命令输出与一键回滚。' })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', { className: 'btn sm', type: 'button', text: '查看全部', onClick: () => ctx.navigate('logs') })
      )
    ),
    auditBody
  );

  root.replaceChildren(heroCard, ...(riskBanner ? [riskBanner] : []), metrics, recentCard);

  let currentEntries = [];
  const expandedIds = new Set();

  function renderRecentTable() {
    if (!currentEntries.length) {
      auditBody.replaceChildren(el('div', { className: 'empty-state', text: '暂无工具调用记录。启动 MCP 并在网页 AI 中连接后，这里将实时展示调用轨迹。' }));
      return;
    }
    const rows = [];
    for (const item of currentEntries) {
      const isExpanded = expandedIds.has(item.id);
      const hasDetail = Boolean(item.diffPreview || item.outputId || item.errorMessage || item.snapshotId);
      rows.push(el('tr', {
        className: hasDetail ? 'audit-row-clickable' : '',
        onClick: hasDetail ? () => {
          if (expandedIds.has(item.id)) expandedIds.delete(item.id);
          else expandedIds.add(item.id);
          renderRecentTable();
        } : null,
      },
        el('td', { className: 'mono cell-nowrap', text: formatTime(item.ts) }),
        el('td', { className: 'mono cell-nowrap', text: item.tool || '—' }),
        el('td', { className: 'cell-nowrap muted-sm', text: item.clientName || (item.authType === 'owner' ? 'Owner' : '—') }),
        el('td', { className: 'mono cell-clip', title: item.argsSummary || '', text: item.argsSummary || '—' }),
        el('td', { className: 'cell-nowrap', text: `${item.durationMs ?? 0}ms` }),
        el('td', { className: 'col-right cell-nowrap' },
          el('span', { className: item.ok ? 'pill ok' : 'pill danger', text: item.ok ? '成功' : (item.errorCode || '失败') })
        )
      ));

      if (isExpanded) {
        const outputHost = el('div');
        rows.push(el('tr', { className: 'audit-detail-row' },
          el('td', { colspan: '6' },
            el('div', { className: 'audit-detail-box' },
              el('div', { className: 'audit-detail-head' },
                el('span', { className: 'muted-sm mono', text: `ID: ${item.id} · 工作区: ${item.workspace || '—'}` }),
                el('div', { className: 'btn-row' },
                  item.outputId
                    ? el('button', {
                        className: 'btn sm',
                        type: 'button',
                        text: '查看完整命令输出',
                        onClick: async (e) => {
                          e.stopPropagation();
                          outputHost.replaceChildren(el('div', { className: 'muted-sm', text: '正在加载输出…' }));
                          try {
                            const out = await ctx.api('GET', `/api/audit/output?id=${encodeURIComponent(item.outputId)}&stream=stdout`);
                            outputHost.replaceChildren(el('pre', { className: 'code-box log-viewer', text: out.content || '（stdout 为空）' }));
                          } catch (err) {
                            outputHost.replaceChildren(el('div', { className: 'field-error', text: err.message }));
                          }
                        },
                      })
                    : null,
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
              item.errorMessage ? el('div', { className: 'field-error', text: `${item.errorCode || 'ERROR'}: ${item.errorMessage}` }) : null,
              item.diffPreview ? renderDiffBlock(item.diffPreview) : null,
              outputHost
            )
          )
        ));
      }
    }

    auditBody.replaceChildren(el('table', { className: 'data-table' },
      el('thead', null,
        el('tr', null,
          el('th', { text: '时间' }),
          el('th', { text: '工具' }),
          el('th', { text: '调用方' }),
          el('th', { text: '参数摘要' }),
          el('th', { text: '耗时' }),
          el('th', { className: 'col-right', text: '结果' })
        )
      ),
      el('tbody', null, ...rows)
    ));
  }

  ctx.api('GET', '/api/audit?limit=8').then((data) => {
    currentEntries = (data && data.entries) || [];
    renderRecentTable();
  }).catch(() => {
    auditBody.replaceChildren(el('div', { className: 'empty-state', text: '读取审计记录失败。' }));
  });

  activeAuditListener = (e) => {
    if (!e || !e.detail) return;
    currentEntries = [e.detail, ...currentEntries.filter((x) => x.id !== e.detail.id)].slice(0, 8);
    renderRecentTable();
  };
  window.addEventListener('localmcp:audit', activeAuditListener);
}
