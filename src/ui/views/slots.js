// Parallel Routing Slots (/r/<slot>/mcp) view component:
//   - Multi-slot editor (Built-in Workspace | External HTTP | External Stdio)
//   - mcpServers JSON batch import drawer
//   - Per-slot tool catalog toggles, readOnlyHint allowlist chips & Stdio stderr viewer

import {
  el,
  createIcon,
  createToggle,
  createEffectBadge,
  createChevronButton,
  bindDirtyForm,
  copyText,
} from '../api.js';
import { parseMcpServersJson, buildClientExportJson } from '../mcp-json.js';

const expandedSlotIds = new Set();
let showNewSlotDrawer = false;
let showImportJsonDrawer = false;
const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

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

export function buildSlotsCard(st, cfg, ctx) {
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
              el('button', {
                className: 'btn sm',
                type: 'button',
                text: '导出 JSON',
                onClick: () => copyText(buildClientExportJson(slot.id, bestUrl), ctx.toast, `已复制插槽 ${slot.id} 的 mcpServers JSON`),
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

          const slotStderrLines = Array.isArray(rt.recentStderr) ? rt.recentStderr : [];
          const slotRestartCount = Number(rt.restartCount) || 0;
          const slotStdioDiag = (slot.kernel.type === 'stdio' && (slotStderrLines.length > 0 || slotRestartCount > 0))
            ? el('details', { className: 'details-panel' },
                el('summary', {
                  text: `Stdio 诊断日志（stderr ${slotStderrLines.length} 行${slotRestartCount > 0 ? ` · 自动重启 ${slotRestartCount} 次` : ''}）`,
                }),
                el('div', { className: 'details-body' },
                  el('pre', {
                    className: 'diff-box',
                    text: slotStderrLines.length > 0 ? slotStderrLines.join('\n') : '暂无 stderr 输出。',
                  })
                )
              )
            : null;

          // Per-slot tool catalog & inline governance toggles (external slots)
          const slotCatalog = Array.isArray(rt.toolCatalog) ? rt.toolCatalog : [];
          let slotToolsDetails = null;
          if (slot.kernel.type !== 'builtin' && slotCatalog.length > 0) {
            const slotGw = (slot.kernel && slot.kernel.gateway) || {};
            let slotSearch = '';
            const slotTbody = el('tbody');
            const slotCountHint = el('span', { className: 'muted-sm' });

            const updateSlotGateway = async (patchGw, msg) => {
              const next = configuredSlots.map((item) => {
                if (item.id !== slot.id) return item;
                return {
                  ...item,
                  kernel: {
                    ...item.kernel,
                    gateway: { ...(item.kernel && item.kernel.gateway), ...patchGw },
                  },
                };
              });
              await persistSlots(next, msg);
            };

            const renderSlotTools = () => {
              const kw = slotSearch.trim().toLowerCase();
              const filtered = slotCatalog.filter((t) => {
                if (!kw) return true;
                return t.name.toLowerCase().includes(kw) || String(t.description || '').toLowerCase().includes(kw);
              });
              slotCountHint.textContent = `显示 ${filtered.length} / ${slotCatalog.length} 个工具`;
              if (!filtered.length) {
                slotTbody.replaceChildren(
                  el('tr', null, el('td', { colSpan: 4, className: 'muted-sm', text: '没有匹配的工具。' }))
                );
                return;
              }
              slotTbody.replaceChildren(
                ...filtered.map((t) => {
                  const tgl = createToggle({
                    checked: !t.disabledByConfig,
                    label: `${t.disabledByConfig ? '启用' : '禁用'} ${t.name}`,
                    onChange: async () => {
                      const cur = new Set(Array.isArray(slotGw.disabledTools) ? slotGw.disabledTools : []);
                      if (tgl.input.checked) cur.delete(t.name);
                      else cur.add(t.name);
                      try {
                        await updateSlotGateway(
                          { disabledTools: Array.from(cur) },
                          `插槽 ${slot.label}：已${tgl.input.checked ? '放行' : '禁用'} ${t.name}`
                        );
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
                      : el('span', { className: 'pill warn', text: '操作' }));
                  const allowChip = !t.readOnly
                    ? el('button', {
                        className: `btn sm${t.inReadOnlyHintAllowlist ? ' primary' : ''}`,
                        type: 'button',
                        style: 'margin-left:6px',
                        title: t.inReadOnlyHintAllowlist ? '点击移出 readOnlyHint 白名单' : '加入此插槽的 readOnlyHint 白名单（客户端免确认）',
                        text: t.inReadOnlyHintAllowlist ? '白名单只读 ×' : '+ 免确认',
                        onClick: async () => {
                          const cur = new Set(Array.isArray(slotGw.readOnlyHintTools) ? slotGw.readOnlyHintTools : []);
                          const adding = !cur.has(t.name);
                          if (adding) cur.add(t.name);
                          else cur.delete(t.name);
                          try {
                            await updateSlotGateway(
                              { readOnlyHintTools: Array.from(cur) },
                              adding ? `插槽 ${slot.label}：已将 ${t.name} 加入免确认白名单` : `插槽 ${slot.label}：已将 ${t.name} 移出白名单`
                            );
                          } catch (err) {
                            ctx.toast(err.message, 'err');
                          }
                        },
                      })
                    : null;
                  const statusPill = t.active
                    ? el('span', { className: 'pill ok', text: '已放行' })
                    : (t.disabledByConfig
                      ? el('span', { className: 'pill warn', text: '禁用' })
                      : el('span', { className: 'pill', text: '只读拦截' }));
                  return el('tr', null,
                    el('td', { className: 'mono cell-nowrap', text: t.name }),
                    el('td', { className: 'cell-nowrap' }, riskPill, allowChip),
                    el('td', { className: 'cell-nowrap' }, statusPill),
                    el('td', { className: 'col-right' }, tgl.wrapper)
                  );
                })
              );
            };

            const slotSearchInput = el('input', {
              type: 'search',
              placeholder: '搜索此插槽工具…',
              onInput: () => {
                slotSearch = slotSearchInput.value;
                renderSlotTools();
              },
            });
            renderSlotTools();

            slotToolsDetails = el('details', { className: 'details-panel' },
              el('summary', { text: `工具清单与单工具治理（${rt.activeToolCount ?? slotCatalog.filter((t) => t.active).length}/${slotCatalog.length} 已放行）` }),
              el('div', { className: 'details-body stack-sm' },
                el('div', { className: 'tool-filter-bar' }, slotSearchInput, slotCountHint),
                el('div', { className: 'table-wrap' },
                  el('table', { className: 'data-table' },
                    el('thead', null,
                      el('tr', null,
                        el('th', { text: '工具名' }),
                        el('th', { text: '风险 / 客户端注解' }),
                        el('th', { text: '状态' }),
                        el('th', { className: 'col-right', text: '放行' })
                      )
                    ),
                    slotTbody
                  )
                )
              )
            );
          }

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
              editor.fields.annotationSelect,
              editor.fields.roAllowInput,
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
              slotStdioDiag,
              slotToolsDetails,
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
