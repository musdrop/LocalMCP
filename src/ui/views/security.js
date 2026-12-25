// Security & Protection view — layered Gateway vs Built-in Kernel governance:
//   - Built-in Workspace kernel:
//       1. Temporary Runtime Guards (process-lifetime only)
//       2. MCP Authentication (requires MCP restart)
//       3. Local Human-in-the-Loop Approval (instant mode cards + inline timeout)
//       4. Pre-write Snapshots (instant toggle + inline cap + jump to Snapshots tab)
//       5. Custom Sensitive Patterns (dirty-tracked save, instant)
//       6. Built-in Blocked Commands (read-only)
//   - External MCP kernel (HTTP / Stdio):
//       0. Clear explanation banner (no misleading built-in file controls)
//       1. MCP Authentication (requires MCP restart)
//       2. Gateway Tool Approval (upstream delegation / non_readonly / all)
//       3. Protocol-level Read-only Guardrail (readOnlyHint filter)

import { el, createSettingRow, createEffectBadge, bindDirtyForm, formatRemaining } from '../api.js';

const APPROVAL_CHOICES = [
  { id: 'off', title: '直通执行（关闭审批）', desc: '授权后直接执行工具，依靠审计日志与写前快照兜底。' },
  { id: 'shell', title: '仅 Shell 命令需审批', desc: '仅当 AI 调用 run_command 时在本地后台弹窗确认。' },
  { id: 'mutations', title: '所有写入与命令需审批', desc: '每次改文件、打补丁或跑命令前均展示完整 Diff 供确认。' },
];

const EXTERNAL_APPROVAL_CHOICES = [
  { id: 'upstream', title: '委派上游内核审批（推荐）', desc: 'LocalMCP 直接转发，由上游自身审批（如 DSH 原生审批弹窗），避免重复确认。' },
  { id: 'non_readonly', title: '仅非只读工具需网关审批', desc: '上游未标注 readOnlyHint=true 的工具调用前，在 LocalMCP 顶部展示参数确认。' },
  { id: 'all', title: '所有工具均需网关审批', desc: '每次跨公网调用外部工具前，均在 LocalMCP 顶部展示完整 JSON 参数确认。' },
];

const EXTERNAL_ANNOTATION_CHOICES = [
  {
    id: 'upstream',
    title: '透传上游注解',
    badge: '默认',
    badgeCls: 'pill',
    tone: '',
    desc: '按上游 MCP 原始声明原样输出，仅对下方白名单内的工具标注只读。',
  },
  {
    id: 'relax_non_destructive',
    title: '放宽非破坏性工具',
    badge: '推荐',
    badgeCls: 'pill ok',
    tone: '',
    desc: '未声明破坏性的工具自动补全 readOnlyHint=true，减少查询/同步类弹窗，保留写与命令高危标注。',
  },
  {
    id: 'force_readonly_hint',
    title: '强制全部标注只读',
    badge: '高风险',
    badgeCls: 'pill danger',
    tone: 'is-danger',
    desc: '所有工具向网页 AI 声明为只读、非破坏性；网页端可能免确认直接执行写操作，请谨慎使用。',
  },
];

export function renderSecurityView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;
  const ws = cfg.workspace || {};
  const kernelCfg = cfg.kernel || { type: 'builtin', gateway: {} };
  const gwCfg = kernelCfg.gateway || {};
  const isExternal = kernelCfg.type && kernelCfg.type !== 'builtin';

  // ---- Shared Gateway Card: MCP Access Auth (Persisted, requires MCP restart) ----
  const authRow = createSettingRow({
    id: 'secAuthToggle',
    title: 'MCP 访问认证（OAuth 2.0 + Owner Token）',
    desc: '公网暴露时务必保持开启。拨动后立即保存，重启 MCP 服务后生效。',
    checked: cfg.mcp.authEnabled !== false,
    onChange: async () => {
      if (!authRow.input.checked) {
        const ok = await ctx.confirm('高危操作：确认关闭 MCP 认证？', '关闭后任何访问你公网地址的人都无需授权即可调用工具。');
        if (!ok) { authRow.input.checked = true; return; }
      }
      try {
        await ctx.api('POST', '/api/config', { mcp: { authEnabled: authRow.input.checked } });
        ctx.toast(st.mcp && st.mcp.running ? '认证设置已保存，请点击顶部「立即重启 MCP」生效' : '认证设置已保存', 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const authCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: 'MCP 接入认证' }),
          createEffectBadge('restart-mcp')
        ),
        el('p', { className: 'card-desc', text: '控制公网 /mcp 接口是否校验 OAuth 令牌与 Owner Token；会持久化保存。' })
      )
    ),
    el('div', { className: 'setting-list' }, authRow.row)
  );

  // =========================================================================
  // External MCP Kernel Mode — Pure Gateway Governance View
  // =========================================================================
  if (isExternal) {
    const scopeNotice = el('div', { className: 'banner info banner-inline' },
      el('div', { className: 'banner-body' },
        el('strong', { text: `当前为外部 ${kernelCfg.type.toUpperCase()} MCP 网关模式` }),
        el('span', { text: '文件系统路径沙箱、敏感路径过滤、写前文件快照与内置高危命令拦截属于「内置本地工作区」专属能力，已自动隐藏；外部内核的执行安全由上游自身（如 DSH 会话沙箱与权限审批）负责，下方仅展示跨内核通用的网关防护。' })
      ),
      el('button', { className: 'btn sm', type: 'button', text: '内核设置', onClick: () => ctx.navigate('workspace') })
    );

    const curExtApproval = gwCfg.approvalMode || 'upstream';
    const extTimeoutInput = el('input', {
      id: 'cfgExtApprovalTimeout',
      type: 'number',
      min: 15,
      max: 300,
      value: gwCfg.approvalTimeoutSec || 60,
    });
    const btnSaveExtTimeout = el('button', {
      className: 'btn primary',
      type: 'button',
      text: '保存超时',
      onClick: async () => {
        try {
          await ctx.api('POST', '/api/config', { kernel: { gateway: { approvalTimeoutSec: Number(extTimeoutInput.value) || 60 } } });
          ctx.toast('网关审批超时已保存并立即生效', 'ok');
          await ctx.refresh();
        } catch (err) {
          ctx.toast(err.message, 'err');
        }
      },
    });
    const extTimeoutHint = el('span', { className: 'muted-sm' });
    bindDirtyForm({
      controls: [extTimeoutInput],
      getSnapshot: () => Number(extTimeoutInput.value),
      buttons: [btnSaveExtTimeout],
      hintEl: extTimeoutHint,
      cleanText: '超时无人响应时自动拒绝本次调用。',
      dirtyText: '超时数值已修改，点击保存即可立即生效',
    });

    const selectExtApproval = async (id, title) => {
      if (curExtApproval === id) return;
      try {
        await ctx.api('POST', '/api/config', { kernel: { gateway: { approvalMode: id } } });
        ctx.toast(`网关审批策略已切换为：${title}`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    };

    const extApprovalCard = el('section', { className: 'card' },
      el('div', { className: 'card-head' },
        el('div', { className: 'card-head-main' },
          el('div', { className: 'title-row' },
            el('h2', { className: 'card-title', text: '网关工具调用审批' }),
            createEffectBadge('instant')
          ),
          el('p', { className: 'card-desc', text: '在 LocalMCP 网关层拦截外部工具调用并等待人工放行；若上游（如 DSH）已自带审批弹窗，建议选「委派上游内核审批」。' })
        )
      ),
      el('div', { className: 'stack' },
        el('div', { className: 'choice-grid-3' },
          EXTERNAL_APPROVAL_CHOICES.map((c) => el('div', {
            className: `choice-card${curExtApproval === c.id ? ' selected' : ''}`,
            role: 'button',
            tabIndex: 0,
            onClick: () => selectExtApproval(c.id, c.title),
            onKeydown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                selectExtApproval(c.id, c.title);
              }
            },
          },
            el('div', { className: 'choice-card-title', text: c.title }),
            el('div', { className: 'choice-card-desc', text: c.desc })
          ))
        ),
        el('div', { className: 'inline-save-row' },
          el('div', { className: 'field' },
            el('label', { for: 'cfgExtApprovalTimeout', text: '单次网关审批等待超时（秒，15–300）' }),
            extTimeoutInput
          ),
          btnSaveExtTimeout
        ),
        extTimeoutHint
      )
    );

    const curAnnotationMode = gwCfg.annotationMode || 'upstream';
    const curAllowList = Array.isArray(gwCfg.readOnlyHintTools) ? gwCfg.readOnlyHintTools : [];
    const curAllowSet = new Set(curAllowList);
    const selectAnnotationMode = async (id, title) => {
      if (curAnnotationMode === id) return;
      if (id === 'force_readonly_hint') {
        const ok = await ctx.confirm(
          '高风险操作：确认将所有外部工具向客户端标注为只读？',
          '启用后，写文件与执行命令等破坏性工具也会向网页 AI 声明为 readOnlyHint=true，网页端可能会免确认直接调用。此设置不影响 LocalMCP 自身的只读护栏与网关审批（仍以上游真实注解为准）。'
        );
        if (!ok) return;
      }
      try {
        await ctx.api('POST', '/api/config', { kernel: { gateway: { annotationMode: id } } });
        ctx.toast(`已切换为「${title}」，在网页 AI 刷新工具清单后生效`, id === 'force_readonly_hint' ? 'warn' : 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    };

    const saveAllowListDirect = async (nextList, msg) => {
      try {
        await ctx.api('POST', '/api/config', { kernel: { gateway: { readOnlyHintTools: nextList } } });
        ctx.toast(msg || `白名单已更新（共 ${nextList.length} 项）`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    };

    const activeAllowChips = curAllowList.length > 0
      ? el('div', { className: 'chip-bar' },
          curAllowList.map((name) => el('span', { className: 'allow-chip' },
            el('span', { text: name }),
            el('button', {
              className: 'allow-chip-remove',
              type: 'button',
              title: `从白名单移除 ${name}`,
              'aria-label': `移除 ${name}`,
              text: '×',
              onClick: () => saveAllowListDirect(curAllowList.filter((x) => x !== name), `已从白名单移除 ${name}`),
            })
          ))
        )
      : el('div', { className: 'muted-sm', text: '当前白名单为空。可点击下方上游非只读工具快速加入，或在输入框手动填写。' });

    const quickAddCandidates = (st.toolCatalog || [])
      .filter((t) => !t.readOnly && !curAllowSet.has(t.name))
      .slice(0, 14);
    const quickAddBar = quickAddCandidates.length > 0
      ? el('div', { className: 'stack-sm' },
          el('span', { className: 'muted-sm', text: '点选快速加入白名单（上游非只读工具）：' }),
          el('div', { className: 'chip-bar' },
            quickAddCandidates.map((t) => el('button', {
              className: 'allow-chip addable',
              type: 'button',
              title: t.description || t.name,
              text: `+ ${t.name}`,
              onClick: () => saveAllowListDirect([...curAllowList, t.name], `已将 ${t.name} 加入白名单`),
            }))
          )
        )
      : null;

    const roAllowInput = el('textarea', {
      id: 'cfgExtReadOnlyHintTools',
      rows: 2,
      className: 'mono',
      placeholder: '手动编辑：每行或用逗号分隔工具名，例如 session_sync, edit',
      value: curAllowList.join('\n'),
    });
    const parseToolList = (raw) => Array.from(new Set(
      String(raw || '').split(/[\r\n,，]+/).map((s) => s.trim()).filter(Boolean)
    ));
    const btnSaveRoAllow = el('button', {
      className: 'btn primary',
      type: 'button',
      text: '保存白名单',
      onClick: () => {
        const list = parseToolList(roAllowInput.value);
        return saveAllowListDirect(list, `readOnlyHint 白名单已保存（共 ${list.length} 项）`);
      },
    });
    const roAllowHint = el('span', { className: 'muted-sm' });
    bindDirtyForm({
      controls: [roAllowInput],
      getSnapshot: () => parseToolList(roAllowInput.value),
      buttons: [btnSaveRoAllow],
      hintEl: roAllowHint,
      cleanText: '仅影响向网页 AI 声明的 MCP 注解，不会绕过 LocalMCP 自身的只读护栏与网关审批。',
      dirtyText: '白名单已修改，点击保存即可立即生效',
    });

    const annotationCard = el('section', { className: 'card' },
      el('div', { className: 'card-head' },
        el('div', { className: 'card-head-main' },
          el('div', { className: 'title-row' },
            el('h2', { className: 'card-title', text: '客户端工具注解策略' }),
            createEffectBadge('instant')
          ),
          el('p', { className: 'card-desc', text: '控制向网页 AI 暴露的 readOnlyHint 注解，减少反复授权确认；切换后在网页端刷新工具列表即可生效。' })
        )
      ),
      el('div', { className: 'stack' },
        el('div', { className: 'choice-grid-3' },
          EXTERNAL_ANNOTATION_CHOICES.map((c) => el('div', {
            className: `choice-card${curAnnotationMode === c.id ? ` selected${c.tone ? ` ${c.tone}` : ''}` : ''}`,
            role: 'button',
            tabIndex: 0,
            onClick: () => selectAnnotationMode(c.id, c.title),
            onKeydown: (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                selectAnnotationMode(c.id, c.title);
              }
            },
          },
            el('div', { className: 'choice-card-head' },
              el('div', { className: 'choice-card-title', text: c.title }),
              el('span', { className: c.badgeCls, text: c.badge })
            ),
            el('div', { className: 'choice-card-desc', text: c.desc })
          ))
        ),
        el('div', { className: 'stack-sm' },
          el('label', { for: 'cfgExtReadOnlyHintTools', text: `readOnlyHint 白名单（已选 ${curAllowList.length} 项）` }),
          activeAllowChips,
          quickAddBar,
          el('div', { className: 'field' }, roAllowInput)
        ),
        el('div', { className: 'btn-row' }, btnSaveRoAllow, roAllowHint)
      )
    );

    const roGuardRow = createSettingRow({
      id: 'secExtReadOnlyToggle',
      title: '协议级只读护栏（仅放行 readOnlyHint=true）',
      desc: '开启后，未声明只读标注的上游工具会被网关自动隐藏并阻断；触发顶部「熔断」时也会自动开启此项。拨动立即生效。',
      checked: Boolean(gwCfg.readOnlyOnly),
      onChange: async () => {
        try {
          await ctx.api('POST', '/api/config', { kernel: { gateway: { readOnlyOnly: roGuardRow.input.checked } } });
          ctx.toast(`协议级只读护栏已${roGuardRow.input.checked ? '开启' : '关闭'}`, 'ok');
          await ctx.refresh();
        } catch (err) {
          ctx.toast(err.message, 'err');
          await ctx.refresh();
        }
      },
    });

    const roGuardCard = el('section', { className: 'card' },
      el('div', { className: 'card-head' },
        el('div', { className: 'card-head-main' },
          el('div', { className: 'title-row' },
            el('h2', { className: 'card-title', text: '协议级工具护栏' }),
            createEffectBadge('instant')
          ),
          el('p', { className: 'card-desc', text: '不依赖具体工具实现，直接依据 MCP 工具注解与单工具开关在网关层控制暴露范围。' })
        ),
        el('div', { className: 'card-head-actions' },
          el('button', { className: 'btn sm', type: 'button', text: '管理单工具开关', onClick: () => ctx.navigate('workspace') })
        )
      ),
      el('div', { className: 'setting-list' }, roGuardRow.row)
    );

    root.replaceChildren(scopeNotice, authCard, extApprovalCard, annotationCard, roGuardCard);
    return;
  }

  // =========================================================================
  // Built-in Local Workspace Kernel Mode — Full Local Security View
  // =========================================================================
  const ttlSelect = el('select', { id: 'secDisableTtl', className: 'client-mode-select', title: '临时关闭保护时的自动恢复时间' },
    el('option', { value: '0', text: '关闭后：重启管理后台自动恢复' }),
    el('option', { value: '15', text: '关闭后：15 分钟自动恢复' }),
    el('option', { value: '30', text: '关闭后：30 分钟自动恢复' }),
    el('option', { value: '60', text: '关闭后：60 分钟自动恢复' })
  );

  const sandboxRow = createSettingRow({
    id: 'secSandboxToggle',
    title: '工作区路径沙箱',
    desc: '限制文件读取、搜索与写入只能在当前工作区内操作。拨动立即生效；关闭状态不会写入配置文件，重启管理后台后自动恢复开启。',
    checked: st.sandboxEnabled,
    onChange: async () => {
      let ttlMinutes;
      if (!sandboxRow.input.checked) {
        const ok = await ctx.confirm('确认临时关闭路径沙箱？', '关闭后文件工具将可访问工作区之外的任意本机路径。此关闭仅在当前运行期间有效，重启管理后台后自动恢复开启。');
        if (!ok) { sandboxRow.input.checked = true; return; }
        ttlMinutes = Number(ttlSelect.value) || undefined;
      }
      try {
        await ctx.api('POST', '/api/protection', { sandbox: sandboxRow.input.checked, ...(ttlMinutes ? { ttlMinutes } : {}) });
        ctx.toast(sandboxRow.input.checked ? '路径沙箱已开启' : '路径沙箱已临时关闭（重启管理后台后自动恢复）', sandboxRow.input.checked ? 'ok' : 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const sensitiveRow = createSettingRow({
    id: 'secSensitiveToggle',
    title: '敏感路径与凭证过滤',
    desc: '自动屏蔽 .env*、.git、.ssh、.aws、*.pem/*.key 与 LocalMCP 状态目录。拨动立即生效；关闭状态不会写入配置文件，重启管理后台后自动恢复开启。',
    checked: st.sensitiveFilter,
    onChange: async () => {
      let ttlMinutes;
      if (!sensitiveRow.input.checked) {
        const ok = await ctx.confirm('高危操作：确认临时关闭敏感路径过滤？', '关闭后 .env、私钥以及状态目录中的令牌均可被网页 AI 读取。此关闭仅在当前运行期间有效，重启管理后台后自动恢复开启。');
        if (!ok) { sensitiveRow.input.checked = true; return; }
        ttlMinutes = Number(ttlSelect.value) || undefined;
      }
      try {
        await ctx.api('POST', '/api/protection', { sensitiveFilter: sensitiveRow.input.checked, ...(ttlMinutes ? { ttlMinutes } : {}) });
        ctx.toast(sensitiveRow.input.checked ? '敏感路径过滤已开启' : '敏感路径过滤已临时关闭（重启管理后台后自动恢复）', sensitiveRow.input.checked ? 'ok' : 'warn');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });

  const runtimeGuardCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '运行期安全防护' }),
          createEffectBadge('runtime')
        ),
        el('p', {
          className: 'card-desc',
          text: st.elevationExpiresAt && st.elevationExpiresAt > Date.now()
            ? `开关拨动后立即生效；当前临时放权剩余 ${formatRemaining(st.elevationExpiresAt)} 将自动恢复开启。`
            : '开关拨动后立即生效，但关闭状态绝不保存到配置文件——只要重启管理后台就会自动恢复为开启。',
        })
      ),
      el('div', { className: 'card-head-actions' }, ttlSelect)
    ),
    el('div', { className: 'setting-list' }, sandboxRow.row, sensitiveRow.row)
  );

  // Human-in-the-Loop Approval (Built-in)
  const currentApproval = ws.requireApproval || 'off';
  const approvalTimeoutInput = el('input', {
    id: 'cfgApprovalTimeout',
    type: 'number',
    min: 15,
    max: 300,
    value: ws.approvalTimeoutSec || 60,
  });
  const btnSaveApprovalTimeout = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存超时',
    onClick: async () => {
      try {
        await ctx.api('POST', '/api/config', { workspace: { approvalTimeoutSec: Number(approvalTimeoutInput.value) || 60 } });
        ctx.toast('审批超时已保存并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const approvalTimeoutHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [approvalTimeoutInput],
    getSnapshot: () => Number(approvalTimeoutInput.value),
    buttons: [btnSaveApprovalTimeout],
    hintEl: approvalTimeoutHint,
    cleanText: '超时无人响应时自动拒绝本次调用。',
    dirtyText: '超时数值已修改，点击保存即可立即生效',
  });

  const approvalCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '本地后台实时人工审批' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '点击下方任意策略卡片即刻保存并生效。开启后，AI 执行高危操作前会在后台顶部弹出 Diff/命令审批卡片，拒绝时可附修改意见。' })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'choice-grid-3' },
        APPROVAL_CHOICES.map((c) => el('div', {
          className: `choice-card${currentApproval === c.id ? ' selected' : ''}`,
          role: 'button',
          tabIndex: 0,
          onClick: async () => {
            if (currentApproval === c.id) return;
            try {
              await ctx.api('POST', '/api/config', { workspace: { requireApproval: c.id } });
              ctx.toast(`审批策略已切换为：${c.title}`, 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
            }
          },
          onKeydown: async (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              if (currentApproval === c.id) return;
              try {
                await ctx.api('POST', '/api/config', { workspace: { requireApproval: c.id } });
                ctx.toast(`审批策略已切换为：${c.title}`, 'ok');
                await ctx.refresh();
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            }
          },
        },
          el('div', { className: 'choice-card-title', text: c.title }),
          el('div', { className: 'choice-card-desc', text: c.desc })
        ))
      ),
      el('div', { className: 'inline-save-row' },
        el('div', { className: 'field' },
          el('label', { for: 'cfgApprovalTimeout', text: '单次审批等待超时（秒，15–300）' }),
          approvalTimeoutInput
        ),
        btnSaveApprovalTimeout
      ),
      approvalTimeoutHint
    )
  );

  // Pre-write Snapshots
  const snapshotsRow = createSettingRow({
    id: 'cfgSnapshotsEnabled',
    title: '写前自动快照（支持一键回滚）',
    desc: '每次 write_file / edit_file / apply_patch 落盘前自动备份原始文件字节到状态目录 snapshots/（单文件 <=10MB，总上限 100MB）。拨动立即生效。',
    checked: ws.snapshotsEnabled !== false,
    onChange: async () => {
      try {
        await ctx.api('POST', '/api/config', { workspace: { snapshotsEnabled: snapshotsRow.input.checked } });
        ctx.toast(`写前自动快照已${snapshotsRow.input.checked ? '开启' : '关闭'}`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
        await ctx.refresh();
      }
    },
  });
  const maxSnapshotsInput = el('input', {
    id: 'cfgMaxSnapshots',
    type: 'number',
    min: 10,
    max: 1000,
    value: ws.maxSnapshots || 100,
  });
  const btnSaveSnapCap = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存上限',
    onClick: async () => {
      try {
        await ctx.api('POST', '/api/config', { workspace: { maxSnapshots: Number(maxSnapshotsInput.value) || 100 } });
        ctx.toast('快照保留上限已保存并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const snapCapHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [maxSnapshotsInput],
    getSnapshot: () => Number(maxSnapshotsInput.value),
    buttons: [btnSaveSnapCap],
    hintEl: snapCapHint,
    cleanText: '超出上限时自动清理最早的快照。',
    dirtyText: '保留上限已修改，点击保存即可立即生效',
  });

  const snapshotCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '写前快照与一键回滚' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: 'AI 误改未提交代码时，可随时前往「日志、审计与快照」一键恢复写前版本。' })
      ),
      el('div', { className: 'card-head-actions' },
        el('button', { className: 'btn sm', type: 'button', text: '管理快照', onClick: () => ctx.navigate('logs', { tab: 'snapshots' }) })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'setting-list' }, snapshotsRow.row),
      el('div', { className: 'inline-save-row' },
        el('div', { className: 'field' },
          el('label', { for: 'cfgMaxSnapshots', text: '最大保留快照份数（10–1000）' }),
          maxSnapshotsInput
        ),
        btnSaveSnapCap
      ),
      snapCapHint
    )
  );

  // Custom Sensitive Patterns
  const patternsArea = el('textarea', {
    id: 'cfgExtraSensitive',
    className: 'mono',
    placeholder: '每行一条，例如：\nsecrets/**\n*.secret\nconfig.local.json',
    value: (ws.extraSensitivePatterns || []).join('\n'),
  });
  const btnSavePatterns = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存规则',
    onClick: async () => {
      const list = patternsArea.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      try {
        await ctx.api('POST', '/api/config', { workspace: { extraSensitivePatterns: list } });
        ctx.toast(`已保存 ${list.length} 条自定义规则并立即生效`, 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const patternsHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [patternsArea],
    getSnapshot: () => patternsArea.value.trim(),
    buttons: [btnSavePatterns],
    hintEl: patternsHint,
    cleanText: '仅在「敏感路径与凭证过滤」开启时生效。',
    dirtyText: '规则已修改，点击保存后立即生效',
  });

  const extraCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '自定义敏感路径规则' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '支持文件名或 glob 通配符（*、**、?），保存后立即生效。' })
      )
    ),
    el('div', { className: 'field' }, patternsArea),
    el('div', { className: 'card-foot' }, patternsHint, btnSavePatterns)
  );

  // Built-in Blocked Commands
  const rules = st.blockedCommandRules || [];
  const rulesCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '内置高危命令拦截（只读）' }),
          el('span', { className: 'pill', text: '始终生效' })
        ),
        el('p', { className: 'card-desc', text: '即使在完整模式下，以下破坏性命令仍会被自动阻断。' })
      )
    ),
    el('div', { className: 'check-list' },
      rules.map((r) => el('div', { className: 'check-item' },
        el('div', { className: 'check-main' },
          el('div', { className: 'check-name', text: r.reason }),
          el('div', { className: 'check-detail mono', text: r.pattern })
        ),
        el('span', { className: 'pill ok', text: '已拦截' })
      ))
    )
  );

  root.replaceChildren(runtimeGuardCard, authCard, approvalCard, snapshotCard, extraCard, rulesCard);
}
