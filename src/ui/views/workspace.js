// Kernel & Tools view:
//   1. MCP Kernel Selector (Built-in Workspace | External HTTP MCP | External Stdio MCP)
//      with quick presets (DSH Session Bridge / DSH CUA MCP) and live connection probe
//   2a. When Built-in Workspace: Workspace directory, permission mode, per-tool toggles, scan/exec params
//   2b. When External MCP: Gateway read-only guardrail + dynamic upstream tool catalog toggles

import {
  el,
  createIcon,
  createToggle,
  createSettingRow,
  createEffectBadge,
  createChevronButton,
  bindDirtyForm,
  copyText,
} from '../api.js';
import { parseMcpServersJson } from '../mcp-json.js';

const expandedSlotIds = new Set();
let showNewSlotDrawer = false;
let showImportJsonDrawer = false;
const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

const KERNEL_CHOICES = [
  {
    id: 'builtin',
    title: '内置本地工作区',
    desc: '开箱即用的 14 个文件读写、搜索、Git 与终端工具（支持路径沙箱与写前快照，适合手机/网页端远程访问本机）。',
  },
  {
    id: 'http',
    title: '外部 HTTP MCP 内核',
    desc: '公网化代理任意本机或内网 Streamable HTTP MCP 服务（可一键接入附带的 DSH 会话桥接插件）。',
  },
  {
    id: 'stdio',
    title: '外部 Stdio MCP 内核',
    desc: '托管任意本地命令行 MCP 子进程（如 SQLite、Playwright、Filesystem、DSH CUA 等），统一套上 OAuth 与治理护栏。',
  },
];

const MODE_CHOICES = [
  { id: 'readonly', title: '只读模式', desc: '仅列出目录、搜索、查找与读取文件，最安全。' },
  { id: 'write', title: '可写模式', desc: '开放 write_file、edit_file 与 apply_patch。' },
  { id: 'full', title: '完整模式（含 Shell）', desc: '额外开放 run_command，可执行本机命令。' },
];

function formatKeyValueLines(obj, sep = ': ') {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj)
    .map(([k, v]) => `${k}${sep}${v}`)
    .join('\n');
}

function parseKeyValueLines(text, sepChar = ':') {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(sepChar);
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function renderWorkspaceView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;
  const ws = cfg.workspace || {};
  const kernelCfg = cfg.kernel || { type: 'builtin', http: {}, stdio: {}, gateway: {} };
  const httpCfg = kernelCfg.http || {};
  const stdioCfg = kernelCfg.stdio || {};
  const gwCfg = kernelCfg.gateway || {};
  const mcpRunning = Boolean(st.mcp && st.mcp.running);

  let selectedKernel = kernelCfg.type || 'builtin';

  // =========================================================================
  // Card 1: MCP Kernel Source (Built-in vs External HTTP vs External Stdio)
  // =========================================================================
  const httpUrlInput = el('input', {
    id: 'cfgKernelHttpUrl',
    type: 'url',
    className: 'mono',
    placeholder: 'http://127.0.0.1:19876/mcp',
    value: httpCfg.url || '',
  });
  const httpTokenInput = el('input', {
    id: 'cfgKernelHttpToken',
    type: 'password',
    className: 'mono',
    placeholder: '可选：上游 MCP 的 Bearer Token（如 DSH 桥接插件生成的令牌）',
    value: httpCfg.bearerToken || '',
  });
  const httpTimeoutInput = el('input', {
    id: 'cfgKernelHttpTimeout',
    type: 'number',
    min: 3000,
    max: 600000,
    value: httpCfg.timeoutMs || 120000,
  });
  const httpHeadersInput = el('textarea', {
    id: 'cfgKernelHttpHeaders',
    className: 'mono',
    placeholder: '可选，每行一条 Key: Value，例如：\nX-Custom-Client: localmcp',
    value: formatKeyValueLines(httpCfg.headers, ': '),
  });

  const stdioCmdInput = el('input', {
    id: 'cfgKernelStdioCmd',
    type: 'text',
    className: 'mono',
    placeholder: '例如 dsh、node 或 npx',
    value: stdioCfg.command || '',
  });
  const stdioArgsInput = el('textarea', {
    id: 'cfgKernelStdioArgs',
    className: 'mono',
    placeholder: '每行一个参数，例如：\n--profile\ncua-mcp',
    value: Array.isArray(stdioCfg.args) ? stdioCfg.args.join('\n') : '',
  });
  const stdioCwdInput = el('input', {
    id: 'cfgKernelStdioCwd',
    type: 'text',
    className: 'mono',
    placeholder: '留空默认使用当前目录',
    value: stdioCfg.cwd || '',
  });
  const stdioEnvInput = el('textarea', {
    id: 'cfgKernelStdioEnv',
    className: 'mono',
    placeholder: '可选，每行一条 KEY=VALUE，例如：\nDSH_CUA_CONSENT=elicit',
    value: formatKeyValueLines(stdioCfg.env, '='),
  });
  const stdioTimeoutInput = el('input', {
    id: 'cfgKernelStdioTimeout',
    type: 'number',
    min: 3000,
    max: 600000,
    value: stdioCfg.timeoutMs || 120000,
  });

  const serverNameInput = el('input', {
    id: 'cfgKernelServerName',
    type: 'text',
    placeholder: '留空默认统一返回 LocalMCP',
    value: gwCfg.serverName || '',
  });

  const probeResultBox = el('div', { hidden: true });

  function collectKernelPayload() {
    return {
      type: selectedKernel,
      http: {
        url: httpUrlInput.value.trim(),
        bearerToken: httpTokenInput.value.trim(),
        headers: parseKeyValueLines(httpHeadersInput.value, ':'),
        timeoutMs: Number(httpTimeoutInput.value) || 120000,
      },
      stdio: {
        command: stdioCmdInput.value.trim(),
        args: stdioArgsInput.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        cwd: stdioCwdInput.value.trim(),
        env: parseKeyValueLines(stdioEnvInput.value, '='),
        timeoutMs: Number(stdioTimeoutInput.value) || 120000,
      },
      gateway: {
        serverName: serverNameInput.value.trim(),
      },
    };
  }

  const kernelHint = el('span', { className: 'muted-sm' });
  const btnTestKernel = el('button', {
    id: 'btnTestKernel',
    className: 'btn',
    type: 'button',
    text: '测试连接并拉取工具',
    onClick: async () => {
      const payload = collectKernelPayload();
      btnTestKernel.disabled = true;
      btnTestKernel.textContent = '连接测试中…';
      probeResultBox.hidden = false;
      probeResultBox.replaceChildren(el('div', { className: 'muted-sm', text: '正在尝试握手上游 MCP 并拉取 tools/list…' }));
      try {
        const report = await ctx.api('POST', '/api/kernel/test', { kernel: payload });
        if (report.ok) {
          const previewNames = (report.tools || []).slice(0, 12).map((t) => t.name).join(', ');
          const extra = (report.tools || []).length > 12 ? ` 等共 ${report.toolCount} 个工具` : `（共 ${report.toolCount} 个工具）`;
          probeResultBox.replaceChildren(
            el('div', { className: 'banner info banner-inline' },
              el('div', { className: 'banner-body' },
                el('strong', { text: `连接成功（${report.latencyMs}ms）· ${(report.serverInfo && report.serverInfo.name) || report.endpoint}` }),
                el('span', { className: 'mono', text: previewNames ? `${previewNames}${extra}` : '上游暂未暴露工具（例如尚未绑定会话）' })
              )
            )
          );
          ctx.toast(`上游连接成功，发现 ${report.toolCount} 个工具`, 'ok');
        } else {
          probeResultBox.replaceChildren(
            el('div', { className: 'banner danger banner-inline' },
              el('div', { className: 'banner-body' },
                el('strong', { text: `连接失败（${report.latencyMs}ms）` }),
                el('span', { text: report.error || '无法连接上游 MCP' })
              )
            )
          );
          ctx.toast(report.error || '上游连接失败', 'err');
        }
      } catch (err) {
        const msg = (err && (err.status === 404 || /Unknown admin endpoint/i.test(err.message)))
          ? '当前运行的 LocalMCP 管理后台进程版本较旧（缺少 /api/kernel/test 接口），请先关闭并重新启动 LocalMCP 管理后台后再试。'
          : err.message;
        probeResultBox.replaceChildren(
          el('div', { className: 'banner danger banner-inline' },
            el('div', { className: 'banner-body' },
              el('strong', { text: '测试失败：' }),
              el('span', { text: msg })
            )
          )
        );
        ctx.toast(msg, 'err');
      } finally {
        btnTestKernel.disabled = false;
        btnTestKernel.textContent = '测试连接并拉取工具';
      }
    },
  });

  const btnSaveKernelOnly = el('button', {
    id: 'btnSaveKernelOnly',
    className: mcpRunning ? 'btn' : 'btn primary',
    type: 'button',
    text: mcpRunning ? '仅保存（稍后重启）' : '保存内核配置',
    onClick: () => saveKernel(false),
  });
  const btnSaveKernelRestart = mcpRunning
    ? el('button', { id: 'btnSaveKernelRestart', className: 'btn primary', type: 'button', text: '保存并重启 MCP', onClick: () => saveKernel(true) })
    : el('button', { id: 'btnSaveKernelStart', className: 'btn', type: 'button', text: '保存并启动 MCP', onClick: () => saveKernel(true) });

  const kernelDirty = bindDirtyForm({
    controls: [
      httpUrlInput, httpTokenInput, httpTimeoutInput, httpHeadersInput,
      stdioCmdInput, stdioArgsInput, stdioCwdInput, stdioEnvInput, stdioTimeoutInput,
      serverNameInput,
    ],
    getSnapshot: collectKernelPayload,
    buttons: [btnSaveKernelOnly, btnSaveKernelRestart],
    hintEl: kernelHint,
    cleanText: mcpRunning
      ? '切换内核或修改上游连接参数后需重启 MCP 生效；当前无未保存更改。'
      : '保存后将在下次启动 MCP 时启用所选内核。',
    dirtyText: mcpRunning ? '内核配置已修改（需重启 MCP 生效）' : '内核配置已修改，点击保存即可',
  });

  async function saveKernel(andRestart) {
    const payload = collectKernelPayload();
    if (payload.type === 'http' && !payload.http.url) {
      ctx.toast('请先填写外部 HTTP MCP 的上游 URL', 'warn');
      return;
    }
    if (payload.type === 'stdio' && !payload.stdio.command) {
      ctx.toast('请先填写外部 Stdio MCP 的启动命令', 'warn');
      return;
    }
    try {
      const res = await ctx.api('POST', '/api/config', { kernel: payload });
      if (andRestart) {
        ctx.toast(mcpRunning ? '内核配置已保存，正在重启 MCP…' : '内核配置已保存，正在启动 MCP…', 'ok');
        await ctx.controlMcp(mcpRunning ? 'restart' : 'start');
      } else {
        const needsRestart = mcpRunning && res.pendingMcpRestart && res.pendingMcpRestart.length > 0;
        ctx.toast(needsRestart ? '内核配置已保存，点击顶部「立即重启 MCP」后生效' : '内核配置已保存', needsRestart ? 'warn' : 'ok');
        await ctx.refresh();
      }
    } catch (err) {
      ctx.toast(err.message, 'err');
    }
  }

  const builtinNote = el('div', { className: 'muted-sm', text: '当前选择 LocalMCP 内置工作区内核，开箱即用；无需额外外部进程，可在下方直接管理目录、权限模式和单工具开关。' });

  const btnDetectDsh = el('button', {
    id: 'btnDetectDshBridge',
    className: 'btn sm',
    type: 'button',
    text: '自动读取本机 DSH 桥接凭据',
    onClick: async () => {
      btnDetectDsh.disabled = true;
      btnDetectDsh.textContent = '检测中…';
      try {
        const info = await ctx.api('GET', '/api/dsh/detect');
        httpUrlInput.value = info.mcpUrl || 'http://127.0.0.1:19876/mcp';
        if (info.token) httpTokenInput.value = info.token;
        httpTimeoutInput.value = '180000';
        serverNameInput.value = '';
        kernelDirty.sync();
        if (info.healthy && info.token) {
          const exposed = info.health && typeof info.health.exposedCount === 'number'
            ? `（在线 · 已开放 ${info.health.exposedCount} 个会话）`
            : '（服务在线）';
          ctx.toast(`已自动导入本机 DSH 桥接地址与 Bearer Token ${exposed}`, 'ok');
        } else if (info.token) {
          ctx.toast('已自动读取本机 DSH Bearer Token（桥接服务当前未在线，请确认 DSH 插件已启用）', 'warn');
        } else {
          ctx.toast('未检测到本机 DSH 桥接凭据，已填入默认地址 127.0.0.1:19876/mcp', 'warn');
        }
      } catch (err) {
        httpUrlInput.value = 'http://127.0.0.1:19876/mcp';
        httpTimeoutInput.value = '180000';
        kernelDirty.sync();
        ctx.toast(`自动检测失败（${err.message}），已填入默认地址`, 'warn');
      } finally {
        btnDetectDsh.disabled = false;
        btnDetectDsh.textContent = '自动读取本机 DSH 桥接凭据';
      }
    },
  });

  const httpSection = el('div', { className: 'stack' },
    el('div', { className: 'btn-row' },
      el('span', { className: 'muted-sm', text: '快捷接入：' }),
      btnDetectDsh
    ),
    el('div', { className: 'grid-2' },
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelHttpUrl', text: '上游 Streamable HTTP URL' }),
        httpUrlInput,
        el('div', { className: 'hint', text: '支持本机或内网标准 MCP HTTP 端点（JSON 与 SSE 响应均兼容）。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelHttpToken', text: '上游 Bearer Token（可选）' }),
        httpTokenInput,
        el('div', { className: 'hint', text: '导出脱敏配置时会自动清除，不会外泄。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelHttpTimeout', text: '单次调用超时（ms，3000–600000）' }),
        httpTimeoutInput,
        el('div', { className: 'hint', text: '若上游（如 DSH）包含人工审批或长耗时命令，建议保持 120000 以上。' })
      )
    ),
    el('details', { className: 'details-panel' },
      el('summary', { text: '高级选项：附加 HTTP Headers' }),
      el('div', { className: 'details-body' },
        el('div', { className: 'field' },
          el('label', { for: 'cfgKernelHttpHeaders', text: '自定义请求头（每行 Key: Value）' }),
          httpHeadersInput
        )
      )
    )
  );

  const stdioSection = el('div', { className: 'stack' },
    el('div', { className: 'btn-row' },
      el('span', { className: 'muted-sm', text: '快捷预设：' }),
      el('button', {
        className: 'btn sm',
        type: 'button',
        text: '填入 DSH 自动电脑操作（cua-mcp）',
        onClick: () => {
          stdioCmdInput.value = 'dsh';
          stdioArgsInput.value = '--profile\ncua-mcp';
          stdioEnvInput.value = 'DSH_CUA_CONSENT=elicit';
          stdioTimeoutInput.value = '180000';
          serverNameInput.value = '';
          kernelDirty.sync();
          ctx.toast('已填入 DSH 自动电脑操作 MCP 预设，点击「测试连接」即可验证', 'ok');
        },
      })
    ),
    el('div', { className: 'grid-2' },
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelStdioCmd', text: '启动命令' }),
        stdioCmdInput,
        el('div', { className: 'hint', text: '如 node、npx、dsh 或可执行文件绝对路径。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelStdioCwd', text: '工作目录（可选）' }),
        stdioCwdInput
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelStdioArgs', text: '命令参数（每行一个）' }),
        stdioArgsInput
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelStdioEnv', text: '附加环境变量（每行 KEY=VALUE，可选）' }),
        stdioEnvInput
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgKernelStdioTimeout', text: '单次调用超时（ms，3000–600000）' }),
        stdioTimeoutInput
      )
    )
  );

  const externalCommonSection = el('div', { className: 'field' },
    el('label', { for: 'cfgKernelServerName', text: '自定义 MCP 显示名称（可选）' }),
    serverNameInput,
    el('div', { className: 'hint', text: '写入 MCP 协议 initialize 握手的 serverInfo.name，留空默认返回 LocalMCP。' })
  );

  const kernelChoiceCards = new Map();
  function syncKernelUI() {
    for (const [id, node] of kernelChoiceCards.entries()) {
      node.classList.toggle('selected', id === selectedKernel);
    }
    builtinNote.hidden = selectedKernel !== 'builtin';
    httpSection.hidden = selectedKernel !== 'http';
    stdioSection.hidden = selectedKernel !== 'stdio';
    externalCommonSection.hidden = selectedKernel === 'builtin';
    btnTestKernel.hidden = selectedKernel === 'builtin';
    if (selectedKernel === 'builtin') probeResultBox.hidden = true;
    kernelDirty.sync();
  }

  const kernelGrid = el('div', { className: 'choice-grid-3' },
    KERNEL_CHOICES.map((k) => {
      const card = el('div', {
        className: 'choice-card',
        role: 'button',
        tabIndex: 0,
        onClick: () => { selectedKernel = k.id; syncKernelUI(); },
        onKeydown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            selectedKernel = k.id;
            syncKernelUI();
          }
        },
      },
        el('div', { className: 'choice-card-title', text: k.title }),
        el('div', { className: 'choice-card-desc', text: k.desc })
      );
      kernelChoiceCards.set(k.id, card);
      return card;
    })
  );

  const kernelCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: 'MCP 内核来源' }),
          createEffectBadge('restart-mcp')
        ),
        el('p', { className: 'card-desc', text: '默认使用开箱即用的内置工作区内核；也可切换为任意外部 MCP 服务，复用 LocalMCP 的公网穿透、OAuth 2.0、审计与熔断网关。' })
      )
    ),
    el('div', { className: 'stack' },
      kernelGrid,
      builtinNote,
      httpSection,
      stdioSection,
      externalCommonSection,
      probeResultBox
    ),
    el('div', { className: 'card-foot' },
      kernelHint,
      el('div', { className: 'btn-row' }, btnTestKernel, btnSaveKernelOnly, btnSaveKernelRestart)
    )
  );
  syncKernelUI();
  const slotsCard = buildSlotsCard(st, cfg, ctx);

  // =========================================================================
  // Branch B: External MCP Kernel Tool Governance & Upstream Tool Catalog
  // =========================================================================
  if (kernelCfg.type !== 'builtin') {
    const kInfo = st.kernel || {};
    const catalog = st.toolCatalog || [];
    const extDisabledSet = new Set(gwCfg.disabledTools || []);
    const extAllowSet = new Set(gwCfg.readOnlyHintTools || []);
    const curAnnMode = gwCfg.annotationMode || 'upstream';

    const roRow = createSettingRow({
      id: 'cfgKernelReadOnly',
      title: '协议级只读护栏（仅放行 readOnlyHint=true 的工具）',
      desc: '开启后，未声明只读标注的上游工具会被网关自动隐藏并阻断调用；拨动立即生效。',
      checked: Boolean(gwCfg.readOnlyOnly),
      onChange: async () => {
        try {
          await ctx.api('POST', '/api/config', { kernel: { gateway: { readOnlyOnly: roRow.input.checked } } });
          ctx.toast(`协议级只读护栏已${roRow.input.checked ? '开启' : '关闭'}`, 'ok');
          await ctx.refresh();
        } catch (err) {
          ctx.toast(err.message, 'err');
          await ctx.refresh();
        }
      },
    });

    const btnRefreshUpstream = el('button', {
      className: 'btn sm',
      type: 'button',
      disabled: !mcpRunning || st.kernelType === 'builtin',
      text: '刷新上游工具',
      onClick: async () => {
        btnRefreshUpstream.disabled = true;
        btnRefreshUpstream.textContent = '刷新中…';
        try {
          const data = await ctx.api('POST', '/api/kernel/refresh', {});
          ctx.toast(`已同步上游工具清单（可用 ${(data.tools || []).length}/${(data.toolCatalog || []).length}）`, 'ok');
          await ctx.refresh();
        } catch (err) {
          ctx.toast(err.message, 'err');
        } finally {
          btnRefreshUpstream.disabled = !mcpRunning || st.kernelType === 'builtin';
          btnRefreshUpstream.textContent = '刷新上游工具';
        }
      },
    });

    let catalogBody;
    if (!mcpRunning) {
      catalogBody = el('div', { className: 'empty-state', text: 'MCP 服务尚未启动。点击右上角「启动 MCP」后，LocalMCP 会连接上游并自动同步工具列表；也可以先在上方点击「测试连接并拉取工具」。' });
    } else if (st.kernelType === 'builtin') {
      catalogBody = el('div', { className: 'empty-state', text: '外部内核配置已保存，请点击顶部「立即重启 MCP」切换至新内核后再管理上游工具。' });
    } else if (!catalog.length) {
      catalogBody = el('div', {
        className: 'empty-state',
        text: kInfo.lastError
          ? `暂未连通上游 MCP：${kInfo.lastError}`
          : '上游 MCP 当前未返回任何工具（若接入了 DSH 会话桥接插件，请先在 DSH 里绑定一个会话后再点「刷新上游工具」）。',
      });
    } else {
      let searchKeyword = '';
      let activeFilter = 'all';
      const tbodyEl = el('tbody');
      const countHintEl = el('span', { className: 'muted-sm' });

      const renderCatalogRows = () => {
        const q = searchKeyword.trim().toLowerCase();
        const filtered = catalog.filter((t) => {
          if (activeFilter === 'readonly' && !t.readOnly) return false;
          if (activeFilter === 'mutating' && t.readOnly) return false;
          if (activeFilter === 'disabled' && !t.disabledByConfig) return false;
          if (q && !t.name.toLowerCase().includes(q) && !(t.description || '').toLowerCase().includes(q)) return false;
          return true;
        });
        countHintEl.textContent = `显示 ${filtered.length} / ${catalog.length} 个工具`;
        if (!filtered.length) {
          tbodyEl.replaceChildren(
            el('tr', null, el('td', { colspan: '5', className: 'muted-sm', style: 'text-align:center;padding:20px;', text: '没有匹配的工具' }))
          );
          return;
        }
        tbodyEl.replaceChildren(
          ...filtered.map((t) => {
            const tgl = createToggle({
              checked: !extDisabledSet.has(t.name),
              onChange: async () => {
                if (tgl.input.checked) extDisabledSet.delete(t.name);
                else extDisabledSet.add(t.name);
                try {
                  await ctx.api('POST', '/api/config', { kernel: { gateway: { disabledTools: Array.from(extDisabledSet) } } });
                  ctx.toast(`上游工具 ${t.name} 已${tgl.input.checked ? '放行' : '禁用'}`, 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                  await ctx.refresh();
                }
              },
            });
            const riskPill = t.readOnly
              ? el('span', { className: 'pill ok', text: '只读' })
              : (t.destructive
                ? el('span', { className: 'pill danger', text: '高危' })
                : el('span', { className: 'pill warn', text: '操作/写入' }));
            const inAllow = extAllowSet.has(t.name);
            const allowChip = !t.readOnly
              ? el('button', {
                  className: `filter-pill${inAllow || t.effectiveReadOnly ? ' active' : ''}`,
                  type: 'button',
                  style: 'margin-left:6px;height:22px;padding:0 7px;font-size:11px;',
                  title: inAllow
                    ? '已在 readOnlyHint 白名单中，点击移出'
                    : (t.effectiveReadOnly
                      ? `当前由注解策略（${curAnnMode}）自动放宽；点击也可加入精确白名单`
                      : '点击加入 readOnlyHint 白名单，减少网页 AI 弹窗'),
                  text: inAllow ? '白名单只读 ×' : (t.effectiveReadOnly ? '→客户端只读' : '+ 免确认'),
                  onClick: async () => {
                    if (inAllow) extAllowSet.delete(t.name);
                    else extAllowSet.add(t.name);
                    try {
                      await ctx.api('POST', '/api/config', { kernel: { gateway: { readOnlyHintTools: Array.from(extAllowSet) } } });
                      ctx.toast(`工具 ${t.name} 已${inAllow ? '移出' : '加入'} readOnlyHint 白名单`, 'ok');
                      await ctx.refresh();
                    } catch (err) {
                      ctx.toast(err.message, 'err');
                    }
                  },
                })
              : null;
            const statusPill = t.active
              ? el('span', { className: 'pill ok', text: '可用' })
              : (t.disabledByConfig
                ? el('span', { className: 'pill warn', text: '网关禁用' })
                : el('span', { className: 'pill', text: '只读护栏拦截' }));
            return el('tr', null,
              el('td', { className: 'mono cell-nowrap', text: t.name }),
              el('td', { className: 'cell-nowrap' }, riskPill, allowChip),
              el('td', { className: 'cell-nowrap' }, statusPill),
              el('td', { className: 'muted-sm', text: t.description || '—' }),
              el('td', { className: 'col-right' }, tgl.wrapper)
            );
          })
        );
      };

      const searchInput = el('input', {
        type: 'search',
        placeholder: '搜索工具名或说明…',
        onInput: () => {
          searchKeyword = searchInput.value;
          renderCatalogRows();
        },
      });
      const filterDefs = [
        { id: 'all', label: `全部 (${catalog.length})` },
        { id: 'readonly', label: `只读 (${catalog.filter((t) => t.readOnly).length})` },
        { id: 'mutating', label: `操作/高危 (${catalog.filter((t) => !t.readOnly).length})` },
        { id: 'disabled', label: `已禁用 (${catalog.filter((t) => t.disabledByConfig).length})` },
      ];
      const filterButtons = filterDefs.map((f) => el('button', {
        className: `filter-pill${f.id === 'all' ? ' active' : ''}`,
        type: 'button',
        text: f.label,
        onClick: () => {
          activeFilter = f.id;
          for (let i = 0; i < filterButtons.length; i++) {
            filterButtons[i].classList.toggle('active', filterDefs[i].id === activeFilter);
          }
          renderCatalogRows();
        },
      }));
      renderCatalogRows();

      catalogBody = el('div', { className: 'stack-sm' },
        el('div', { className: 'tool-filter-bar' },
          searchInput,
          el('div', { className: 'tool-filter-pills' }, ...filterButtons),
          countHintEl
        ),
        el('div', { className: 'table-wrap' },
        el('table', { className: 'data-table' },
          el('thead', null,
            el('tr', null,
              el('th', { text: '上游工具名' }),
              el('th', { text: '风险标注 / 客户端注解' }),
              el('th', { text: '状态' }),
              el('th', { text: '说明' }),
              el('th', { className: 'col-right', text: '网关放行' })
            )
          ),
          tbodyEl
        ))
      );
    }

    const upstreamStatusBanner = (mcpRunning && st.kernelType !== 'builtin' && kInfo.lastError)
      ? el('div', { className: 'banner warn banner-inline' },
          el('div', { className: 'banner-body' },
            el('strong', { text: '上游连接异常：' }),
            el('span', { text: kInfo.lastError })
          ))
      : null;

    const extToolsCard = el('section', { className: 'card' },
      el('div', { className: 'card-head' },
        el('div', { className: 'card-head-main' },
          el('div', { className: 'title-row' },
            el('h2', { className: 'card-title', text: '网关工具过滤与上游工具清单' }),
            createEffectBadge('instant')
          ),
          el('p', {
            className: 'card-desc',
            text: 'LocalMCP 网关从上游动态同步 tools/list，支持按工具逐一放行/禁用或开启协议级只读护栏；本地工作区目录、路径沙箱与写前快照不适用于外部内核，已自动隐藏。',
          })
        ),
        el('div', { className: 'card-head-actions' },
          el('button', { className: 'btn sm', type: 'button', text: '注解策略', onClick: () => ctx.navigate('security') }),
          btnRefreshUpstream
        )
      ),
      el('div', { className: 'stack' },
        upstreamStatusBanner,
        el('div', { className: 'setting-list' }, roRow.row),
        catalogBody
      )
    );

    root.replaceChildren(kernelCard, slotsCard, extToolsCard);
    return;
  }

  // =========================================================================
  // Branch A: Built-in Local Workspace Kernel (Default Out-of-the-Box Cards)
  // =========================================================================
  const wsInput = el('input', { id: 'workspaceInput', type: 'text', className: 'mono', value: st.workspaceRoot || ws.root });
  const presetsWrap = el('div');

  const presets = ws.presets || [];
  if (!presets.length) {
    presetsWrap.replaceChildren(el('div', { className: 'muted-sm', text: '切换目录后会自动记录到常用工作区列表。' }));
  } else {
    presetsWrap.replaceChildren(
      el('div', { className: 'preset-list' },
        ...presets.map((p) => el('div', { className: 'preset-item' },
          el('span', { className: 'preset-path', title: p, text: p }),
          el('div', { className: 'btn-row' },
            el('button', {
              className: 'btn sm',
              type: 'button',
              disabled: p === st.workspaceRoot,
              text: p === st.workspaceRoot ? '当前' : '切换',
              onClick: async () => {
                try {
                  await ctx.api('POST', '/api/workspace', { workspace: p });
                  ctx.toast('工作区已切换并立即生效', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            }),
            el('button', {
              className: 'btn danger-ghost sm',
              type: 'button',
              text: '移除',
              onClick: async () => {
                const next = presets.filter((item) => item !== p);
                try {
                  await ctx.api('POST', '/api/config', { workspace: { presets: next } });
                  ctx.toast('已移除收藏', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            })
          )
        ))
      )
    );
  }

  const wsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '工作区目录' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '切换目录后立即生效并保存到本地配置，无需重启 MCP。' })
      )
    ),
    el('div', { className: 'stack' },
      st.workspaceWarning
        ? el('div', { className: 'banner warn banner-inline' },
            el('div', { className: 'banner-body' },
              el('strong', { text: '目录范围提醒：' }),
              el('span', { text: st.workspaceWarning })
            ))
        : null,
      el('div', { className: 'field' },
        el('label', { for: 'workspaceInput', text: '绝对路径' }),
        el('div', { className: 'input-group' },
          wsInput,
          el('button', {
            className: 'btn',
            type: 'button',
            text: '浏览目录…',
            onClick: () => ctx.openFolderPicker({
              initialPath: wsInput.value.trim() || st.workspaceRoot,
              onSelect: async (chosen) => {
                wsInput.value = chosen;
                try {
                  await ctx.api('POST', '/api/workspace', { workspace: chosen });
                  ctx.toast('工作区已切换并立即生效', 'ok');
                  await ctx.refresh();
                } catch (err) {
                  ctx.toast(err.message, 'err');
                }
              },
            }),
          }),
          el('button', {
            className: 'btn primary',
            type: 'button',
            text: '切换工作区',
            onClick: async () => {
              const target = wsInput.value.trim();
              if (!target) { ctx.toast('请输入目录路径', 'warn'); return; }
              try {
                await ctx.api('POST', '/api/workspace', { workspace: target });
                ctx.toast('工作区已切换并立即生效', 'ok');
                await ctx.refresh();
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            },
          })
        )
      ),
      el('div', { className: 'field' },
        el('label', { text: '常用工作区' }),
        presetsWrap
      )
    )
  );

  // Permission mode
  const modeCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '权限模式' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '点击卡片即刻切换并生效，无需重启服务。' })
      )
    ),
    el('div', { className: 'choice-grid-3' },
      MODE_CHOICES.map((m) => el('div', {
        className: `choice-card${st.mode === m.id ? ' selected' : ''}`,
        role: 'button',
        tabIndex: 0,
        onClick: async () => {
          if (st.mode === m.id) return;
          if (m.id === 'full') {
            const ok = await ctx.confirm('确认切换至完整模式？', '完整模式下网页 AI 可以通过 run_command 以当前系统用户身份执行命令。');
            if (!ok) return;
          }
          try {
            await ctx.api('POST', '/api/mode', { mode: m.id });
            ctx.toast(`权限模式已切换为 ${m.title}`, 'ok');
            await ctx.refresh();
          } catch (err) {
            ctx.toast(err.message, 'err');
          }
        },
        onKeydown: async (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (st.mode === m.id) return;
            if (m.id === 'full') {
              const ok = await ctx.confirm('确认切换至完整模式？', '完整模式下网页 AI 可以通过 run_command 以当前系统用户身份执行命令。');
              if (!ok) return;
            }
            try {
              await ctx.api('POST', '/api/mode', { mode: m.id });
              ctx.toast(`权限模式已切换为 ${m.title}`, 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
            }
          }
        },
      },
        el('div', { className: 'choice-card-title', text: m.title }),
        el('div', { className: 'choice-card-desc', text: m.desc })
      ))
    )
  );

  // Per-tool switches
  const catalog = st.toolCatalog || [];
  const disabledSet = new Set(ws.disabledTools || []);
  const toolTable = el('table', { className: 'data-table' },
    el('thead', null,
      el('tr', null,
        el('th', { text: '工具名' }),
        el('th', { text: '最低模式' }),
        el('th', { text: '状态' }),
        el('th', { text: '说明' }),
        el('th', { className: 'col-right', text: '启用' })
      )
    ),
    el('tbody', null,
      catalog.map((t) => {
        const tgl = createToggle({
          checked: !disabledSet.has(t.name),
          onChange: async () => {
            if (tgl.input.checked) disabledSet.delete(t.name);
            else disabledSet.add(t.name);
            try {
              await ctx.api('POST', '/api/config', { workspace: { disabledTools: Array.from(disabledSet) } });
              ctx.toast(`工具 ${t.name} 已${tgl.input.checked ? '启用' : '禁用'}`, 'ok');
              await ctx.refresh();
            } catch (err) {
              ctx.toast(err.message, 'err');
              await ctx.refresh();
            }
          },
        });
        const statusPill = t.active
          ? el('span', { className: 'pill ok', text: '可用' })
          : (t.disabledByConfig
            ? el('span', { className: 'pill warn', text: '已禁用' })
            : el('span', { className: 'pill', text: `需 ${t.minMode}` }));
        return el('tr', null,
          el('td', { className: 'mono cell-nowrap', text: t.name }),
          el('td', { className: 'cell-nowrap', text: t.minMode }),
          el('td', { className: 'cell-nowrap' }, statusPill),
          el('td', { className: 'muted-sm', text: t.description }),
          el('td', { className: 'col-right' }, tgl.wrapper)
        );
      })
    )
  );

  const toolsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '单工具开关' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '按工具粒度精细启停，拨动开关即刻生效并保存。' })
      )
    ),
    el('div', { className: 'table-wrap' }, toolTable)
  );

  // Scan & execution parameters
  const skipDirsInput = el('input', {
    id: 'cfgSkipDirs',
    type: 'text',
    className: 'mono',
    value: (ws.skipDirs || []).join(', '),
    placeholder: '.git, node_modules, dist',
  });
  const cmdTimeoutInput = el('input', {
    id: 'cfgCmdTimeout',
    type: 'number',
    min: 1000,
    max: 300000,
    value: ws.commandTimeoutMs || 30000,
  });

  const btnSaveParams = el('button', {
    className: 'btn primary',
    type: 'button',
    text: '保存参数',
    onClick: async () => {
      const skipDirs = skipDirsInput.value.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      const commandTimeoutMs = Number(cmdTimeoutInput.value) || 30000;
      try {
        await ctx.api('POST', '/api/config', { workspace: { skipDirs, commandTimeoutMs } });
        ctx.toast('扫描与执行参数已保存并立即生效', 'ok');
        await ctx.refresh();
      } catch (err) {
        ctx.toast(err.message, 'err');
      }
    },
  });
  const paramsHint = el('span', { className: 'muted-sm' });
  bindDirtyForm({
    controls: [skipDirsInput, cmdTimeoutInput],
    getSnapshot: () => ({ skipDirs: skipDirsInput.value.trim(), timeout: Number(cmdTimeoutInput.value) }),
    buttons: [btnSaveParams],
    hintEl: paramsHint,
    cleanText: '超时范围 1000–300000 毫秒；保存后立即生效。',
    dirtyText: '参数已修改，点击保存后立即生效',
  });

  const paramsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '扫描与执行参数' }),
          createEffectBadge('instant')
        ),
        el('p', { className: 'card-desc', text: '控制遍历忽略目录及命令默认超时，保存后立即生效。' })
      )
    ),
    el('div', { className: 'grid-2' },
      el('div', { className: 'field' },
        el('label', { for: 'cfgSkipDirs', text: '忽略目录（逗号分隔）' }),
        skipDirsInput
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgCmdTimeout', text: 'run_command 默认超时（ms）' }),
        cmdTimeoutInput
      )
    ),
    el('div', { className: 'card-foot' },
      paramsHint,
      btnSaveParams
    )
  );

  root.replaceChildren(kernelCard, slotsCard, wsCard, modeCard, toolsCard, paramsCard);
}
function slotTypeLabel(type) {
  if (type === 'builtin') return '本地目录';
  if (type === 'stdio') return 'Stdio MCP';
  return 'HTTP MCP';
}

function buildSlotEditorControls(initial, ctx, { includeId = false, onDirtyChange = null } = {}) {
  const k = (initial && initial.kernel) || { type: 'builtin', workspaceRoot: '', mode: 'readonly', http: {}, stdio: {}, gateway: {} };
  const http = k.http || {};
  const stdio = k.stdio || {};
  const gw = k.gateway || {};

  const idInput = includeId
    ? el('input', {
        type: 'text',
        className: 'mono',
        placeholder: '如 docs、cua、dsh（仅字母/数字/-/_）',
        value: (initial && initial.id) || '',
      })
    : null;
  const labelInput = el('input', {
    type: 'text',
    placeholder: '显示名称，如 文档目录 / 自动电脑操作',
    value: (initial && initial.label) || '',
  });
  const typeSelect = el('select', null,
    el('option', { value: 'builtin', text: '内置本地目录（workspace）' }),
    el('option', { value: 'http', text: '外部 HTTP MCP（Streamable HTTP）' }),
    el('option', { value: 'stdio', text: '外部 Stdio MCP（本地子进程）' })
  );
  typeSelect.value = k.type || 'builtin';

  // Builtin fields
  const wsRootInput = el('input', {
    type: 'text',
    className: 'mono',
    placeholder: '目标本地目录绝对路径',
    value: k.workspaceRoot || (ctx.status && ctx.status.workspaceRoot) || '',
  });
  const modeSelect = el('select', null,
    el('option', { value: 'readonly', text: '只读模式（推荐）' }),
    el('option', { value: 'write', text: '可写模式' }),
    el('option', { value: 'full', text: '完整模式（含 Shell）' })
  );
  modeSelect.value = k.mode || 'readonly';

  // HTTP fields
  const httpUrlInput = el('input', {
    type: 'url',
    className: 'mono',
    placeholder: 'http://127.0.0.1:19876/mcp',
    value: http.url || '',
  });
  const httpTokenInput = el('input', {
    type: 'password',
    className: 'mono',
    placeholder: '可选：Bearer Token',
    value: http.bearerToken || '',
  });
  const httpTimeoutInput = el('input', {
    type: 'number',
    min: 3000,
    max: 600000,
    value: http.timeoutMs || 120000,
  });
  const httpHeadersInput = el('textarea', {
    className: 'mono',
    placeholder: '可选，每行 Key: Value',
    value: formatKeyValueLines(http.headers, ': '),
  });

  // Stdio fields
  const stdioCmdInput = el('input', {
    type: 'text',
    className: 'mono',
    placeholder: '如 dsh、node 或 npx',
    value: stdio.command || '',
  });
  const stdioArgsInput = el('textarea', {
    className: 'mono',
    placeholder: '每行一个参数，如：\n--profile\ncua-mcp',
    value: Array.isArray(stdio.args) ? stdio.args.join('\n') : '',
  });
  const stdioCwdInput = el('input', {
    type: 'text',
    className: 'mono',
    placeholder: '留空默认当前目录',
    value: stdio.cwd || '',
  });
  const stdioEnvInput = el('textarea', {
    className: 'mono',
    placeholder: '每行 KEY=VALUE（可选）',
    value: formatKeyValueLines(stdio.env, '='),
  });
  const stdioTimeoutInput = el('input', {
    type: 'number',
    min: 3000,
    max: 600000,
    value: stdio.timeoutMs || 120000,
  });

  // External gateway options
  const roCheck = createToggle({ checked: Boolean(gw.readOnlyOnly), label: '仅放行只读工具' });
  const approvalSelect = el('select', null,
    el('option', { value: 'upstream', text: '委派上游内核审批（推荐）' }),
    el('option', { value: 'non_readonly', text: '非只读工具由 LocalMCP 审批' }),
    el('option', { value: 'all', text: '全部工具由 LocalMCP 审批' })
  );
  approvalSelect.value = gw.approvalMode || 'upstream';
  const annotationSelect = el('select', null,
    el('option', { value: 'upstream', text: '透传上游注解（默认）' }),
    el('option', { value: 'relax_non_destructive', text: '放宽非破坏性工具（推荐）' }),
    el('option', { value: 'force_readonly_hint', text: '强制全部标注只读（高风险）' })
  );
  annotationSelect.value = gw.annotationMode || 'upstream';
  const roAllowInput = el('input', {
    type: 'text',
    placeholder: '可选，英文逗号分隔工具名，如 edit, session_sync',
    value: (gw.readOnlyHintTools || []).join(', '),
  });

  const builtinBox = el('div', { className: 'grid-2' },
    el('div', { className: 'field' },
      el('label', { text: '工作区目录' }),
      el('div', { className: 'input-group' },
        wsRootInput,
        el('button', {
          className: 'btn sm',
          type: 'button',
          text: '浏览…',
          onClick: () => ctx.openFolderPicker({
            initialPath: wsRootInput.value.trim(),
            onSelect: (chosen) => {
              wsRootInput.value = chosen;
              if (onDirtyChange) onDirtyChange();
            },
          }),
        })
      )
    ),
    el('div', { className: 'field' },
      el('label', { text: '权限模式' }),
      modeSelect
    )
  );

  const btnSlotDetectDsh = el('button', {
    className: 'btn sm',
    type: 'button',
    text: '自动读取本机 DSH 凭据',
    onClick: async () => {
      btnSlotDetectDsh.disabled = true;
      btnSlotDetectDsh.textContent = '检测中…';
      try {
        const info = await ctx.api('GET', '/api/dsh/detect');
        httpUrlInput.value = info.mcpUrl || 'http://127.0.0.1:19876/mcp';
        if (info.token) httpTokenInput.value = info.token;
        httpTimeoutInput.value = '180000';
        if (onDirtyChange) onDirtyChange();
        if (info.healthy && info.token) {
          ctx.toast('已自动读取本机 DSH 桥接地址与 Bearer Token（服务在线）', 'ok');
        } else if (info.token) {
          ctx.toast('已填入本机 DSH 桥接 Token（桥接服务暂未在线，请确认 DSH 已启动）', 'warn');
        } else {
          ctx.toast('未发现本机 DSH 桥接凭据，已填入默认地址 127.0.0.1:19876/mcp', 'warn');
        }
      } catch (err) {
        ctx.toast(err.message, 'err');
      } finally {
        btnSlotDetectDsh.disabled = false;
        btnSlotDetectDsh.textContent = '自动读取本机 DSH 凭据';
      }
    },
  });

  const httpBox = el('div', { className: 'stack' },
    el('div', { className: 'btn-row' }, btnSlotDetectDsh),
    el('div', { className: 'grid-2' },
      el('div', { className: 'field' },
        el('label', { text: '上游 HTTP MCP 地址' }),
        httpUrlInput
      ),
      el('div', { className: 'field' },
        el('label', { text: 'Bearer Token（可选）' }),
        httpTokenInput
      ),
      el('div', { className: 'field' },
        el('label', { text: '调用超时（ms）' }),
        httpTimeoutInput
      )
    ),
    el('details', { className: 'details-panel' },
      el('summary', { text: '附加 HTTP Headers（可选）' }),
      el('div', { className: 'details-body' },
        el('div', { className: 'field' },
          el('label', { text: '自定义请求头（每行 Key: Value）' }),
          httpHeadersInput
        )
      )
    )
  );

  const stdioBox = el('div', { className: 'grid-2' },
    el('div', { className: 'field' },
      el('label', { text: '启动命令' }),
      stdioCmdInput
    ),
    el('div', { className: 'field' },
      el('label', { text: '工作目录（可选）' }),
      stdioCwdInput
    ),
    el('div', { className: 'field' },
      el('label', { text: '命令参数（每行一个）' }),
      stdioArgsInput
    ),
    el('div', { className: 'field' },
      el('label', { text: '环境变量（每行 KEY=VALUE）' }),
      stdioEnvInput
    ),
    el('div', { className: 'field' },
      el('label', { text: '调用超时（ms）' }),
      stdioTimeoutInput
    )
  );

  const extGwBox = el('div', { className: 'grid-2' },
    el('div', { className: 'field' },
      el('label', { text: '网关审批策略' }),
      approvalSelect
    ),
    el('div', { className: 'field' },
      el('label', { text: '协议级只读护栏' }),
      el('div', { className: 'btn-row' },
        roCheck.wrapper,
        el('span', { className: 'muted-sm', text: '仅放行 readOnlyHint=true 的只读工具' })
      )
    ),
    el('div', { className: 'field' },
      el('label', { text: '客户端工具注解策略' }),
      annotationSelect
    ),
    el('div', { className: 'field' },
      el('label', { text: 'readOnlyHint 白名单（逗号分隔）' }),
      roAllowInput
    )
  );

  function syncVisible() {
    const t = typeSelect.value;
    builtinBox.hidden = t !== 'builtin';
    httpBox.hidden = t !== 'http';
    stdioBox.hidden = t !== 'stdio';
    extGwBox.hidden = t === 'builtin';
  }
  typeSelect.addEventListener('change', () => {
    syncVisible();
    if (onDirtyChange) onDirtyChange();
  });
  syncVisible();

  const baseGrid = el('div', { className: includeId ? 'grid-3' : 'grid-2' },
    ...(includeId
      ? [el('div', { className: 'field' },
          el('label', { text: '插槽路由 ID（生成 /r/<id>/mcp）' }),
          idInput
        )]
      : []),
    el('div', { className: 'field' },
      el('label', { text: '显示名称' }),
      labelInput
    ),
    el('div', { className: 'field' },
      el('label', { text: '内核类型' }),
      typeSelect
    )
  );

  const container = el('div', { className: 'stack' }, baseGrid, builtinBox, httpBox, stdioBox, extGwBox);

  function collectSlot(fallbackId) {
    const id = includeId ? idInput.value.trim().toLowerCase() : fallbackId;
    const t = typeSelect.value;
    return {
      id,
      label: labelInput.value.trim() || `插槽 ${id}`,
      enabled: initial && initial.enabled !== undefined ? initial.enabled !== false : true,
      kernel: {
        type: t,
        workspaceRoot: wsRootInput.value.trim(),
        mode: modeSelect.value,
        http: {
          url: httpUrlInput.value.trim(),
          bearerToken: httpTokenInput.value.trim(),
          headers: parseKeyValueLines(httpHeadersInput.value, ':'),
          timeoutMs: Number(httpTimeoutInput.value) || 120000,
        },
        stdio: {
          command: stdioCmdInput.value.trim(),
          args: stdioArgsInput.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
          cwd: stdioCwdInput.value.trim(),
          env: parseKeyValueLines(stdioEnvInput.value, '='),
          timeoutMs: Number(stdioTimeoutInput.value) || 120000,
        },
        gateway: {
          readOnlyOnly: Boolean(roCheck.input.checked),
          disabledTools: (gw.disabledTools || []),
          approvalMode: approvalSelect.value,
          approvalTimeoutSec: gw.approvalTimeoutSec || 60,
          serverName: gw.serverName || '',
          annotationMode: annotationSelect.value,
          readOnlyHintTools: roAllowInput.value.split(/[\r\n,，]+/).map((s) => s.trim()).filter(Boolean),
        },
      },
    };
  }

  return {
    container,
    fields: {
      idInput,
      labelInput,
      typeSelect,
      wsRootInput,
      modeSelect,
      httpUrlInput,
      httpTokenInput,
      httpTimeoutInput,
      httpHeadersInput,
      stdioCmdInput,
      stdioArgsInput,
      stdioCwdInput,
      stdioEnvInput,
      stdioTimeoutInput,
      roCheck,
      approvalSelect,
      annotationSelect,
      roAllowInput,
    },
    syncVisible,
    collectSlot,
  };
}

function buildSlotsCard(st, cfg, ctx) {
  const configuredSlots = Array.isArray(cfg.slots) ? cfg.slots : [];
  const runtimeSlots = new Map((st.slots || []).map((s) => [s.id, s]));
  const mcpRunning = Boolean(st.mcp && st.mcp.running);
  const tunnelPub = (st.tunnel && st.tunnel.publicBaseUrl)
    || (cfg.publishing && cfg.publishing.publicBaseUrl)
    || '';
  const pubOrigin = tunnelPub ? tunnelPub.replace(/\/+$/, '') : '';

  async function persistSlots(nextSlots, toastMsg) {
    await ctx.api('POST', '/api/config', { slots: nextSlots });
    if (toastMsg) ctx.toast(toastMsg, 'ok');
    await ctx.refresh();
  }

  const btnAddSlot = el('button', {
    id: 'btnAddSlot',
    className: showNewSlotDrawer ? 'btn sm' : 'btn primary sm',
    type: 'button',
    text: showNewSlotDrawer ? '收起新建面板' : '+ 新增插槽',
  });

  const btnImportJson = el('button', {
    id: 'btnImportMcpJson',
    className: showImportJsonDrawer ? 'btn primary sm' : 'btn sm',
    type: 'button',
    text: showImportJsonDrawer ? '收起 JSON 导入' : '导入 mcpServers JSON',
  });

  const newDrawerHost = el('div');
  const importDrawerHost = el('div');

  function renderImportDrawer() {
    btnImportJson.className = showImportJsonDrawer ? 'btn primary sm' : 'btn sm';
    btnImportJson.textContent = showImportJsonDrawer ? '收起 JSON 导入' : '导入 mcpServers JSON';
    if (!showImportJsonDrawer) {
      importDrawerHost.replaceChildren();
      importDrawerHost.hidden = true;
      return;
    }
    importDrawerHost.hidden = false;
    const existingIds = configuredSlots.map((s) => s.id);
    let lastResult = null;

    const jsonTextarea = el('textarea', {
      id: 'importMcpJsonInput',
      className: 'mono import-json-textarea',
      rows: 7,
      placeholder: '粘贴 Cursor / Claude Desktop / VS Code 的 mcpServers JSON，例如：\n{\n  "mcpServers": {\n    "sqlite": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-sqlite", "./app.db"] },\n    "local-api": { "url": "http://127.0.0.1:19876/mcp", "headers": { "Authorization": "Bearer xxx" } }\n  }\n}',
    });
    const overwriteCheck = el('input', { type: 'checkbox', checked: false });
    const previewHost = el('div', { className: 'stack-sm' });
    const btnDoImport = el('button', {
      id: 'btnConfirmImportMcpJson',
      className: 'btn primary sm',
      type: 'button',
      disabled: true,
      text: '一键导入并热生效',
    });

    function refreshPreview() {
      const raw = jsonTextarea.value.trim();
      if (!raw) {
        lastResult = null;
        btnDoImport.disabled = true;
        btnDoImport.textContent = '一键导入并热生效';
        previewHost.replaceChildren();
        return;
      }
      const res = parseMcpServersJson(raw, { existingSlotIds: existingIds, maxSlots: 16 });
      lastResult = res;
      const nodes = [];
      if (res.errors.length > 0) {
        nodes.push(el('div', { className: `banner ${res.ok ? 'warn' : 'danger'} banner-inline` },
          el('div', { className: 'banner-body' },
            el('strong', { text: res.ok ? '部分条目已跳过：' : '无法解析：' }),
            el('span', { text: res.errors.join('；') })
          )));
      }
      if (res.slots.length > 0) {
        const overwrite = overwriteCheck.checked;
        const actionable = res.slots.filter((item) => !item.conflict || overwrite);
        nodes.push(el('div', { className: 'import-preview-list' },
          res.slots.map((item) => {
            const skippedByConflict = item.conflict && !overwrite;
            return el('div', { className: `import-preview-row${skippedByConflict ? ' is-muted' : ''}` },
              el('div', { className: 'btn-row' },
                el('span', { className: 'slot-label', text: item.slot.label }),
                el('span', { className: 'slot-route-chip', text: `/r/${item.slot.id}/mcp` }),
                el('span', { className: 'pill', text: item.slot.kernel.type === 'http' ? 'HTTP' : 'Stdio' }),
                item.conflict
                  ? el('span', { className: overwrite ? 'pill warn' : 'pill', text: overwrite ? '覆盖同名' : '已存在（跳过）' })
                  : el('span', { className: 'pill ok', text: '新增' })
              ),
              el('span', { className: 'overview-slot-url', title: item.summary, text: item.summary })
            );
          })
        ));
        btnDoImport.disabled = actionable.length === 0;
        btnDoImport.textContent = actionable.length > 0
          ? `一键导入 ${actionable.length} 个插槽并热生效`
          : '无新插槽可导入（勾选覆盖可更新同名）';
      } else {
        btnDoImport.disabled = true;
        btnDoImport.textContent = '一键导入并热生效';
      }
      previewHost.replaceChildren(...nodes);
    }

    jsonTextarea.addEventListener('input', refreshPreview);
    overwriteCheck.addEventListener('change', refreshPreview);

    btnDoImport.addEventListener('click', async () => {
      if (!lastResult || !lastResult.ok) return;
      const overwrite = overwriteCheck.checked;
      const nextSlots = [...configuredSlots];
      let added = 0;
      let updated = 0;
      for (const item of lastResult.slots) {
        const idx = nextSlots.findIndex((s) => s.id === item.slot.id);
        if (idx >= 0) {
          if (!overwrite) continue;
          nextSlots[idx] = item.slot;
          updated += 1;
        } else {
          nextSlots.push(item.slot);
          added += 1;
        }
      }
      if (added === 0 && updated === 0) {
        ctx.toast('没有可导入的插槽', 'warn');
        return;
      }
      if (nextSlots.length > 16) {
        ctx.toast('最多支持 16 个并行路由插槽，请精简后再导入', 'warn');
        return;
      }
      btnDoImport.disabled = true;
      try {
        showImportJsonDrawer = false;
        const parts = [];
        if (added > 0) parts.push(`新增 ${added} 个`);
        if (updated > 0) parts.push(`覆盖 ${updated} 个`);
        await persistSlots(nextSlots, `已导入插槽（${parts.join('，')}）并立即热生效`);
      } catch (err) {
        showImportJsonDrawer = true;
        ctx.toast(err.message, 'err');
      } finally {
        btnDoImport.disabled = false;
      }
    });

    importDrawerHost.replaceChildren(
      el('div', { className: 'slot-new-drawer import-json-drawer' },
        el('div', { className: 'field' },
          el('label', { for: 'importMcpJsonInput', text: '粘贴 mcpServers / servers JSON（兼容 Claude Desktop、Cursor、VS Code）' }),
          jsonTextarea,
          el('div', { className: 'hint', text: '自动识别 Stdio（command/args/env）与 Streamable HTTP（url/headers/Bearer Token），导入后立即可通过 /r/<slot>/mcp 经由公网隧道与 OAuth 访问。' })
        ),
        previewHost,
        el('div', { className: 'slot-body-foot' },
          el('label', { className: 'btn-row muted-sm', style: 'cursor:pointer' },
            overwriteCheck,
            el('span', { text: '允许覆盖同名插槽' })
          ),
          el('div', { className: 'btn-row' },
            el('button', {
              className: 'btn sm',
              type: 'button',
              text: '取消',
              onClick: () => { showImportJsonDrawer = false; renderImportDrawer(); },
            }),
            btnDoImport
          )
        )
      )
    );
  }
  function renderNewDrawer() {
    btnAddSlot.className = showNewSlotDrawer ? 'btn sm' : 'btn primary sm';
    btnAddSlot.textContent = showNewSlotDrawer ? '收起新建面板' : '+ 新增插槽';
    if (!showNewSlotDrawer) {
      newDrawerHost.replaceChildren();
      newDrawerHost.hidden = true;
      return;
    }
    newDrawerHost.hidden = false;
    const editor = buildSlotEditorControls({
      id: '',
      label: '',
      enabled: true,
      kernel: { type: 'builtin', workspaceRoot: st.workspaceRoot || '', mode: 'readonly' },
    }, ctx, { includeId: true });
    const newProbeBox = el('div', { hidden: true });

    const presetRow = el('div', { className: 'btn-row' },
      el('span', { className: 'muted-sm', text: '快速模板：' }),
      el('button', {
        className: 'btn sm',
        type: 'button',
        text: '本地目录',
        onClick: () => {
          editor.fields.typeSelect.value = 'builtin';
          if (!editor.fields.idInput.value.trim()) editor.fields.idInput.value = 'project-2';
          if (!editor.fields.labelInput.value.trim()) editor.fields.labelInput.value = '第二工作区';
          editor.syncVisible();
        },
      }),
      el('button', {
        className: 'btn sm',
        type: 'button',
        text: '本机 DSH 桥接（自动导入）',
        onClick: async () => {
          editor.fields.typeSelect.value = 'http';
          editor.fields.idInput.value = editor.fields.idInput.value.trim() || 'dsh';
          editor.fields.labelInput.value = editor.fields.labelInput.value.trim() || 'DSH 会话桥接';
          editor.syncVisible();
          try {
            const info = await ctx.api('GET', '/api/dsh/detect');
            editor.fields.httpUrlInput.value = info.mcpUrl || 'http://127.0.0.1:19876/mcp';
            if (info.token) editor.fields.httpTokenInput.value = info.token;
            editor.fields.httpTimeoutInput.value = '180000';
            ctx.toast(info.token ? '已自动读取本机 DSH 桥接地址与 Token' : '已填入 DSH 默认地址 127.0.0.1:19876/mcp', info.token ? 'ok' : 'warn');
          } catch (err) {
            editor.fields.httpUrlInput.value = 'http://127.0.0.1:19876/mcp';
            ctx.toast(err.message, 'err');
          }
        },
      }),
      el('button', {
        className: 'btn sm',
        type: 'button',
        text: 'DSH 自动电脑操作（CUA）',
        onClick: () => {
          editor.fields.typeSelect.value = 'stdio';
          editor.fields.idInput.value = editor.fields.idInput.value.trim() || 'cua';
          editor.fields.labelInput.value = editor.fields.labelInput.value.trim() || 'DSH CUA';
          editor.fields.stdioCmdInput.value = 'dsh';
          editor.fields.stdioArgsInput.value = '--profile\ncua-mcp';
          editor.fields.stdioEnvInput.value = 'DSH_CUA_CONSENT=elicit';
          editor.fields.stdioTimeoutInput.value = '180000';
          editor.syncVisible();
          ctx.toast('已填入 DSH CUA Stdio 模板', 'ok');
        },
      })
    );

    const btnTestNew = el('button', {
      className: 'btn sm',
      type: 'button',
      text: '测试上游连接',
      onClick: async () => {
        const slot = editor.collectSlot('');
        if (slot.kernel.type === 'builtin') {
          ctx.toast('本地目录插槽无需连接测试，直接创建即可热生效', 'ok');
          return;
        }
        btnTestNew.disabled = true;
        newProbeBox.hidden = false;
        newProbeBox.replaceChildren(el('div', { className: 'muted-sm', text: '正在探测上游 MCP…' }));
        try {
          const report = await ctx.api('POST', '/api/kernel/test', { kernel: slot.kernel });
          newProbeBox.replaceChildren(
            el('div', { className: `banner ${report.ok ? 'info' : 'danger'} banner-inline` },
              el('div', { className: 'banner-body' },
                el('strong', { text: report.ok ? `连接成功（${report.latencyMs}ms，${report.toolCount} 工具）` : `连接失败（${report.latencyMs}ms）` }),
                el('span', { text: report.ok ? ((report.serverInfo && report.serverInfo.name) || report.endpoint) : (report.error || '无法连接') })
              ))
          );
        } catch (err) {
          newProbeBox.replaceChildren(el('div', { className: 'banner danger banner-inline' }, el('div', { className: 'banner-body' }, el('span', { text: err.message }))));
        } finally {
          btnTestNew.disabled = false;
        }
      },
    });

    const btnCreateSlot = el('button', {
      className: 'btn primary sm',
      type: 'button',
      text: '创建并热生效',
      onClick: async () => {
        const nextSlot = editor.collectSlot('');
        if (!nextSlot.id || !SLOT_ID_RE.test(nextSlot.id)) {
          ctx.toast('请填写合法的插槽路由 ID（仅字母、数字、下划线或短横线，如 docs、cua）', 'warn');
          return;
        }
        if (configuredSlots.some((s) => s.id === nextSlot.id)) {
          ctx.toast(`插槽 ID "${nextSlot.id}" 已存在`, 'warn');
          return;
        }
        if (nextSlot.kernel.type === 'http' && !nextSlot.kernel.http.url) {
          ctx.toast('请先填写上游 HTTP MCP 地址', 'warn');
          return;
        }
        if (nextSlot.kernel.type === 'stdio' && !nextSlot.kernel.stdio.command) {
          ctx.toast('请先填写 Stdio 启动命令', 'warn');
          return;
        }
        try {
          showNewSlotDrawer = false;
          await persistSlots([...configuredSlots, nextSlot], `插槽 /r/${nextSlot.id}/mcp 已创建并热生效`);
        } catch (err) {
          showNewSlotDrawer = true;
          ctx.toast(err.message, 'err');
        }
      },
    });

    const newSlotDrawer = el('div', { className: 'slot-new-drawer' },
      presetRow,
      editor.container,
      newProbeBox,
      el('div', { className: 'slot-body-foot' },
        el('span', { className: 'muted-sm', text: '创建后自动挂载到同一条公网隧道，支持路径级 OAuth 发现，无需重启 MCP。' }),
        el('div', { className: 'btn-row' },
          el('button', {
            className: 'btn sm',
            type: 'button',
            text: '取消',
            onClick: () => { showNewSlotDrawer = false; renderNewDrawer(); },
          }),
          btnTestNew,
          btnCreateSlot
        )
      )
    );
    newDrawerHost.replaceChildren(newSlotDrawer);
  }
  btnAddSlot.addEventListener('click', () => {
    showNewSlotDrawer = !showNewSlotDrawer;
    if (showNewSlotDrawer) {
      showImportJsonDrawer = false;
      renderImportDrawer();
    }
    renderNewDrawer();
  });
  btnImportJson.addEventListener('click', () => {
    showImportJsonDrawer = !showImportJsonDrawer;
    if (showImportJsonDrawer) {
      showNewSlotDrawer = false;
      renderNewDrawer();
    }
    renderImportDrawer();
  });
  renderNewDrawer();
  renderImportDrawer();

  let slotsBody;
  if (!configuredSlots.length) {
    slotsBody = el('div', {
      className: 'empty-state',
      text: '尚未挂载并行路由插槽。你可以点击右上角「导入 mcpServers JSON」批量导入 Cursor / Claude / VS Code 的本地 MCP，或点击「+ 新增插槽」挂载任意 Stdio / HTTP MCP 与本地目录。',
    });
  } else {
    slotsBody = el('div', { className: 'slot-list' },
      configuredSlots.map((slot) => {
        const rt = runtimeSlots.get(slot.id) || {};
        const isExpanded = expandedSlotIds.has(slot.id);
        const enabled = slot.enabled !== false;
        const slotPublicUrl = rt.publicMcpUrl || (pubOrigin ? `${pubOrigin}/r/${slot.id}/mcp` : '');
        const slotLocalUrl = rt.localMcpUrl || (st.mcp && st.mcp.baseUrl ? `${st.mcp.baseUrl.replace(/\/+$/, '')}/r/${slot.id}/mcp` : '');
        const bestUrl = slotPublicUrl || slotLocalUrl || `/r/${slot.id}/mcp`;

        let dotCls = 'slot-dot';
        let statusPill;
        if (!enabled) {
          statusPill = el('span', { className: 'pill', text: '已停用' });
        } else if (!mcpRunning) {
          statusPill = el('span', { className: 'pill', text: '待启动 MCP' });
        } else if (rt.connected) {
          dotCls = 'slot-dot ok';
          statusPill = el('span', { className: 'pill ok', text: `${rt.activeToolCount ?? rt.toolCount ?? 0} 工具` });
        } else {
          dotCls = 'slot-dot warn';
          statusPill = el('span', { className: 'pill warn', text: '未连通' });
        }

        const endpointSummary = rt.endpoint
          || (slot.kernel.type === 'builtin'
            ? slot.kernel.workspaceRoot
            : (slot.kernel.type === 'http'
              ? (slot.kernel.http && slot.kernel.http.url)
              : [slot.kernel.stdio && slot.kernel.stdio.command, ...((slot.kernel.stdio && slot.kernel.stdio.args) || [])].filter(Boolean).join(' ')))
          || '—';

        const enableToggle = createToggle({
          checked: enabled,
          label: enabled ? '停用此插槽' : '启用此插槽',
          onChange: async () => {
            const next = configuredSlots.map((item) => item.id === slot.id ? { ...item, enabled: enableToggle.input.checked } : item);
            try {
              await persistSlots(next, `插槽 ${slot.label} 已${enableToggle.input.checked ? '启用并热挂载' : '停用'}`);
            } catch (err) {
              ctx.toast(err.message, 'err');
              await ctx.refresh();
            }
          },
        });

        const copyIcon = createIcon('copy');
        const copyBtn = el('button', {
          className: 'icon-action-btn',
          type: 'button',
          title: slotPublicUrl ? `复制公网地址：${slotPublicUrl}` : `复制地址：${bestUrl}`,
          'aria-label': `复制插槽 ${slot.label} 地址`,
          onClick: () => copyText(bestUrl, ctx.toast, `已复制插槽地址：${bestUrl}`),
        }, copyIcon);

        const chevronBtn = createChevronButton({
          expanded: isExpanded,
          label: isExpanded ? '收起插槽详情' : '展开插槽详情',
        });

        const bodyHost = el('div', { hidden: !isExpanded });
        let bodyBuilt = false;

        function ensureBodyBuilt() {
          if (bodyBuilt) return;
          bodyBuilt = true;
          let syncSlotDirty = null;
          const editor = buildSlotEditorControls(slot, ctx, {
            includeId: false,
            onDirtyChange: () => { if (syncSlotDirty) syncSlotDirty(); },
          });
          const slotProbeBox = el('div', { hidden: true });

          const urlBar = el('div', { className: 'field' },
            el('label', { text: slotPublicUrl ? '公网 MCP 接入地址（支持 RFC 9728 路径级 OAuth）' : '本机 MCP 接入地址' }),
            el('div', { className: 'input-group' },
              el('input', { type: 'text', className: 'mono', readOnly: true, value: bestUrl }),
              el('button', {
                className: 'btn sm',
                type: 'button',
                text: '复制地址',
                onClick: () => copyText(bestUrl, ctx.toast, `已复制 ${bestUrl}`),
              }),
              ...(slot.kernel.type !== 'builtin' && mcpRunning && enabled
                ? [el('button', {
                    className: 'btn sm',
                    type: 'button',
                    text: '刷新工具',
                    onClick: async () => {
                      try {
                        await ctx.api('POST', '/api/slots/refresh', { slotId: slot.id });
                        ctx.toast(`插槽 ${slot.label} 工具清单已同步`, 'ok');
                        await ctx.refresh();
                      } catch (err) {
                        ctx.toast(err.message, 'err');
                      }
                    },
                  })]
                : [])
            )
          );

          const errBanner = (enabled && mcpRunning && rt.lastError)
            ? el('div', { className: 'banner warn banner-inline' },
                el('div', { className: 'banner-body' },
                  el('strong', { text: '上游状态：' }),
                  el('span', { text: rt.lastError })
                ))
            : null;

          const btnTestSlot = el('button', {
            className: 'btn sm',
            type: 'button',
            text: '测试连接',
            onClick: async () => {
              const draft = editor.collectSlot(slot.id);
              if (draft.kernel.type === 'builtin') {
                ctx.toast('本地目录插槽无需外部连接测试', 'ok');
                return;
              }
              btnTestSlot.disabled = true;
              slotProbeBox.hidden = false;
              slotProbeBox.replaceChildren(el('div', { className: 'muted-sm', text: '正在测试上游连接…' }));
              try {
                const report = await ctx.api('POST', '/api/kernel/test', { kernel: draft.kernel });
                slotProbeBox.replaceChildren(
                  el('div', { className: `banner ${report.ok ? 'info' : 'danger'} banner-inline` },
                    el('div', { className: 'banner-body' },
                      el('strong', { text: report.ok ? `连接成功（${report.latencyMs}ms，${report.toolCount} 工具）` : `连接失败（${report.latencyMs}ms）` }),
                      el('span', { text: report.ok ? ((report.serverInfo && report.serverInfo.name) || report.endpoint) : (report.error || '无法连接') })
                    ))
                );
              } catch (err) {
                slotProbeBox.replaceChildren(el('div', { className: 'banner danger banner-inline' }, el('div', { className: 'banner-body' }, el('span', { text: err.message }))));
              } finally {
                btnTestSlot.disabled = false;
              }
            },
          });

          const btnSaveSlot = el('button', {
            className: 'btn primary sm',
            type: 'button',
            text: '保存修改（热生效）',
            onClick: async () => {
              const updated = editor.collectSlot(slot.id);
              if (updated.kernel.type === 'http' && !updated.kernel.http.url) {
                ctx.toast('请先填写上游 HTTP MCP 地址', 'warn');
                return;
              }
              if (updated.kernel.type === 'stdio' && !updated.kernel.stdio.command) {
                ctx.toast('请先填写 Stdio 启动命令', 'warn');
                return;
              }
              updated.enabled = enabled;
              const next = configuredSlots.map((item) => item.id === slot.id ? updated : item);
              try {
                await persistSlots(next, `插槽 ${updated.label} 已保存并热更新`);
              } catch (err) {
                ctx.toast(err.message, 'err');
              }
            },
          });
          const slotDirtyHint = el('span', { className: 'muted-sm' });
          const slotDirty = bindDirtyForm({
            controls: [
              editor.fields.labelInput,
              editor.fields.typeSelect,
              editor.fields.wsRootInput,
              editor.fields.modeSelect,
              editor.fields.httpUrlInput,
              editor.fields.httpTokenInput,
              editor.fields.httpTimeoutInput,
              editor.fields.httpHeadersInput,
              editor.fields.stdioCmdInput,
              editor.fields.stdioArgsInput,
              editor.fields.stdioCwdInput,
              editor.fields.stdioEnvInput,
              editor.fields.stdioTimeoutInput,
              editor.fields.roCheck.input,
              editor.fields.approvalSelect,
            ],
            getSnapshot: () => editor.collectSlot(slot.id),
            buttons: [btnSaveSlot],
            hintEl: slotDirtyHint,
            cleanText: '修改后保存将立即热生效，无需重启 MCP。',
            dirtyText: '插槽配置已修改，点击保存后立即热生效',
          });
          syncSlotDirty = () => slotDirty.sync();

          bodyHost.replaceChildren(
            el('div', { className: 'slot-body' },
              urlBar,
              errBanner,
              editor.container,
              slotProbeBox,
              el('div', { className: 'slot-body-foot' },
                el('div', { className: 'btn-row' },
                  el('button', {
                    className: 'btn danger-ghost sm',
                    type: 'button',
                    text: '删除插槽',
                    onClick: async () => {
                      const ok = await ctx.confirm(`删除插槽「${slot.label}」？`, `路由 /r/${slot.id}/mcp 将立即卸载并停止服务，不会影响默认 /mcp 主内核。`);
                      if (!ok) return;
                      const next = configuredSlots.filter((item) => item.id !== slot.id);
                      try {
                        await persistSlots(next, `已删除插槽 /r/${slot.id}/mcp`);
                        expandedSlotIds.delete(slot.id);
                      } catch (err) {
                        ctx.toast(err.message, 'err');
                      }
                    },
                  }),
                  slotDirtyHint
                ),
                el('div', { className: 'btn-row' },
                  btnTestSlot,
                  btnSaveSlot
                )
              )
            )
          );
        }
        if (isExpanded) ensureBodyBuilt();

        const toggleExpand = () => {
          const nextOpen = !expandedSlotIds.has(slot.id);
          if (nextOpen) {
            expandedSlotIds.add(slot.id);
            ensureBodyBuilt();
          } else {
            expandedSlotIds.delete(slot.id);
          }
          bodyHost.hidden = !nextOpen;
          chevronBtn.classList.toggle('is-open', nextOpen);
          chevronBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
          const nextLabel = nextOpen ? '收起插槽详情' : '展开插槽详情';
          chevronBtn.title = nextLabel;
          chevronBtn.setAttribute('aria-label', nextLabel);
        };
        chevronBtn.addEventListener('click', toggleExpand);

        const head = el('div', { className: 'slot-head', onClick: toggleExpand },
          el('div', { className: 'slot-main' },
            el('span', { className: dotCls }),
            el('div', { className: 'slot-info' },
              el('div', { className: 'slot-title-row' },
                el('span', { className: 'slot-label', text: slot.label }),
                el('span', { className: 'slot-route-chip', text: `/r/${slot.id}/mcp` }),
                el('span', { className: 'pill', text: slotTypeLabel(slot.kernel.type) }),
                statusPill
              ),
              el('div', { className: 'slot-sub mono', title: endpointSummary, text: endpointSummary })
            )
          ),
          el('div', {
            className: 'slot-actions',
            onClick: (e) => e.stopPropagation(),
          },
            copyBtn,
            enableToggle.wrapper,
            chevronBtn
          )
        );

        return el('div', { className: 'slot-item' }, head, bodyHost);
      })
    );
  }

  return el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '并行路由插槽（/r/<slot>/mcp）' }),
          createEffectBadge('instant')
        ),
        el('p', {
          className: 'card-desc',
          text: '保留默认 /mcp 主内核的同时，按路径挂载额外目录或外部 MCP，共用同一条公网隧道与 OAuth 鉴权；增删改立即热生效，无需重启 MCP。',
        })
      ),
      el('div', { className: 'card-head-actions' }, btnImportJson, btnAddSlot)
    ),
    el('div', { className: 'stack' }, importDrawerHost, newDrawerHost, slotsBody)
  );
}
