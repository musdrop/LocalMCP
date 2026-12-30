// Zero-dependency parser converting standard Claude Desktop / Cursor / VS Code
// `mcpServers` (or `servers`) JSON snippets into LocalMCP parallel routing slots.

// Shared by the browser, the CLI and the persistent configuration validator.
export const MAX_SLOTS = 16;
export const SLOT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const RESERVED_SLOT_IDS = new Set([
  'default', 'mcp', 'oauth', 'health', 's', 'r', 'api', 'panel', 'ui', 'well-known',
]);

function clampTimeout(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 120000;
  return Math.max(3000, Math.min(600000, Math.round(n)));
}

function slugifySlotId(rawName, usedIds) {
  let base = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  if (!base || !/^[a-z0-9]/.test(base)) base = `mcp-${base || 'srv'}`;
  if (RESERVED_SLOT_IDS.has(base)) base = `mcp-${base}`;
  base = base.slice(0, 32);
  if (!SLOT_ID_RE.test(base)) base = 'mcp-srv';

  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate) || RESERVED_SLOT_IDS.has(candidate)) {
    const tag = `-${suffix++}`;
    candidate = `${base.slice(0, 32 - tag.length)}${tag}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function sanitizeStringMap(obj, maxEntries = 64) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (count >= maxEntries) break;
    const key = String(k || '').trim();
    if (!key || v === undefined || v === null) continue;
    out[key] = String(v);
    count += 1;
  }
  return out;
}

function isSingleServerConfig(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  return typeof obj.command === 'string'
    || typeof obj.url === 'string'
    || typeof obj.serverUrl === 'string'
    || typeof obj.endpoint === 'string';
}

function extractServerEntries(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { entries: [], formatError: 'JSON 根节点必须是对象（例如 { "mcpServers": { ... } }）。' };
  }
  if (parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
    return { entries: Object.entries(parsed.mcpServers) };
  }
  if (parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)) {
    return { entries: Object.entries(parsed.servers) };
  }
  if (isSingleServerConfig(parsed)) {
    const fallbackName = typeof parsed.name === 'string' && parsed.name.trim()
      ? parsed.name.trim()
      : (typeof parsed.url === 'string'
        ? (() => { try { return new URL(parsed.url).hostname.split('.')[0] || 'http-mcp'; } catch (_) { return 'http-mcp'; } })()
        : String(parsed.command || 'stdio-mcp').split(/[\\/]/).pop().replace(/\.[^.]+$/, '') || 'stdio-mcp');
    return { entries: [[fallbackName, parsed]] };
  }
  const directEntries = Object.entries(parsed).filter(([, v]) => isSingleServerConfig(v));
  if (directEntries.length > 0) {
    return { entries: directEntries };
  }
  return { entries: [], formatError: '未识别到 mcpServers / servers 映射，也未找到包含 command 或 url 的服务定义。' };
}

export function parseMcpServersJson(rawInput, { existingSlotIds = [], maxSlots = MAX_SLOTS } = {}) {
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!text) {
    return { ok: false, slots: [], errors: ['请先粘贴 mcpServers JSON 配置。'] };
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { ok: false, slots: [], errors: [`JSON 语法错误：${err && err.message ? err.message : '无法解析'}`] };
  }

  const { entries, formatError } = extractServerEntries(parsed);
  if (formatError) {
    return { ok: false, slots: [], errors: [formatError] };
  }
  if (entries.length === 0) {
    return { ok: false, slots: [], errors: ['mcpServers 对象为空，未发现可导入的服务。'] };
  }

  const existingSet = new Set(
    (Array.isArray(existingSlotIds) ? existingSlotIds : [])
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const usedBatchIds = new Set();
  let totalSlots = existingSet.size;
  const slots = [];
  const errors = [];

  for (const [rawKey, rawCfg] of entries) {
    if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
      errors.push(`「${rawKey}」不是有效的对象配置，已跳过。`);
      continue;
    }

    const rawUrl = [rawCfg.url, rawCfg.serverUrl, rawCfg.endpoint]
      .find((v) => typeof v === 'string' && v.trim());
    const rawCommand = typeof rawCfg.command === 'string' ? rawCfg.command.trim() : '';
    const slotId = slugifySlotId(rawKey, usedBatchIds);
    const label = String(rawKey || slotId).trim().slice(0, 40) || `槽位 ${slotId}`;
    const enabled = rawCfg.disabled === true ? false : rawCfg.enabled !== false;
    const timeoutMs = clampTimeout(rawCfg.timeoutMs ?? rawCfg.timeout);
    const gateway = {
      readOnlyOnly: false,
      disabledTools: [],
      approvalMode: 'upstream',
      approvalTimeoutSec: 60,
      serverName: '',
      annotationMode: 'upstream',
      readOnlyHintTools: [],
    };

    if (rawUrl) {
      let parsedUrl;
      try {
        parsedUrl = new URL(rawUrl.trim());
      } catch (_) {
        errors.push(`「${rawKey}」的 URL 无效（${rawUrl}），已跳过。`);
        continue;
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        errors.push(`「${rawKey}」仅支持 http:// 或 https:// 地址，已跳过。`);
        continue;
      }
      const rawHeaders = sanitizeStringMap(rawCfg.headers, 32);
      let bearerToken = typeof rawCfg.bearerToken === 'string' ? rawCfg.bearerToken.trim() : '';
      const cleanHeaders = {};
      for (const [hk, hv] of Object.entries(rawHeaders)) {
        if (!bearerToken && hk.toLowerCase() === 'authorization' && /^Bearer\s+/i.test(hv)) {
          bearerToken = hv.replace(/^Bearer\s+/i, '').trim();
        } else {
          cleanHeaders[hk] = hv;
        }
      }
      slots.push({
        sourceKey: rawKey,
        conflict: existingSet.has(slotId),
        summary: parsedUrl.href,
        slot: {
          id: slotId,
          label,
          enabled,
          kernel: {
            type: 'http',
            workspaceRoot: '',
            mode: 'readonly',
            http: {
              url: parsedUrl.href,
              bearerToken,
              headers: cleanHeaders,
              timeoutMs,
            },
            stdio: { command: '', args: [], cwd: '', env: {}, timeoutMs: 120000 },
            gateway,
          },
        },
      });
    } else if (rawCommand) {
      const args = Array.isArray(rawCfg.args)
        ? rawCfg.args.map((a) => String(a)).slice(0, 64)
        : [];
      const env = sanitizeStringMap(rawCfg.env, 64);
      const cwd = typeof rawCfg.cwd === 'string' ? rawCfg.cwd.trim() : '';
      slots.push({
        sourceKey: rawKey,
        conflict: existingSet.has(slotId),
        summary: [rawCommand, ...args].join(' '),
        slot: {
          id: slotId,
          label,
          enabled,
          kernel: {
            type: 'stdio',
            workspaceRoot: '',
            mode: 'readonly',
            http: { url: '', bearerToken: '', headers: {}, timeoutMs: 120000 },
            stdio: {
              command: rawCommand,
              args,
              cwd,
              env,
              timeoutMs,
            },
            gateway,
          },
        },
      });
    } else {
      errors.push(`「${rawKey}」缺少 command 或 url 字段，已跳过。`);
      continue;
    }
    if (!existingSet.has(slotId)) totalSlots++;
    if (totalSlots > maxSlots) {
      return { ok: false, slots: [], errors: [`合计最多支持 ${maxSlots} 个并行路由插槽，请精简后再导入。`] };
    }
  }

  return {
    ok: slots.length > 0,
    slots,
    errors,
  };
}

export function mergeSlotImport(existingSlots, items, overwrite) {
  const nextSlots = [...existingSlots];
  const added = [];
  const updated = [];
  const skipped = [];
  for (const { slot } of items) {
    const index = nextSlots.findIndex((s) => s.id === slot.id);
    if (index < 0) {
      nextSlots.push(slot);
      added.push(slot);
    } else if (overwrite) {
      nextSlots[index] = slot;
      updated.push(slot);
    } else {
      skipped.push(slot.id);
    }
  }
  return { nextSlots, added, updated, skipped };
}

export function buildClientExportJson(serverKey, mcpUrl) {
  const key = String(serverKey || 'localmcp').trim() || 'localmcp';
  const url = String(mcpUrl || '').trim();
  return JSON.stringify({
    mcpServers: {
      [key]: {
        url,
      },
    },
  }, null, 2);
}
