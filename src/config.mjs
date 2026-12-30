// LocalMCP — persistent configuration store (<stateDir>/config.json) and
// persistent local Admin Token management (<stateDir>/admin-token.txt).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MODES } from './tools.mjs';
import { MAX_SLOTS, SLOT_ID_RE } from './ui/mcp-json.js';

export const CONFIG_SCHEMA_VERSION = 1;
export const DEFAULT_PANEL_PORT = 18765;
export const DEFAULT_MCP_PORT = 8766;

export const PUBLISHING_PROVIDERS = ['auto', 'external', 'tailscale', 'quick', 'named', 'ssh', 'none'];
export const FRP_PROXY_TYPES = ['http', 'https', 'tcp'];
export const APPROVAL_MODES = ['off', 'shell', 'mutations'];
export const KERNEL_TYPES = ['builtin', 'http', 'stdio'];
export const EXTERNAL_APPROVAL_MODES = ['upstream', 'non_readonly', 'all'];
export const EXTERNAL_ANNOTATION_MODES = ['upstream', 'relax_non_destructive', 'force_readonly_hint'];
export { MAX_SLOTS };
const RESERVED_SLOT_IDS = new Set(['default', 'mcp', 'health', 'oauth', 'api', 'ui', 'panel', 'r', 's']);
export const ALL_TOOL_NAMES = [
  'list_dir',
  'search_files',
  'find_files',
  'read_file',
  'read_many_files',
  'read_media',
  'get_file_info',
  'git_inspect',
  'write_file',
  'edit_file',
  'apply_patch',
  'run_command',
  'read_command_output',
  'workspace_info',
];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function atomicWriteFile(filePath, content, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
  }
}

export function configFilePath(stateDir) {
  return path.join(path.resolve(stateDir), 'config.json');
}

export function adminTokenFilePath(stateDir) {
  return path.join(path.resolve(stateDir), 'admin-token.txt');
}

export function createDefaultConfig({ workspaceDir = process.cwd() } = {}) {
  const resolvedWs = path.resolve(workspaceDir || process.cwd());
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    panel: {
      host: '127.0.0.1',
      port: DEFAULT_PANEL_PORT,
      persistAdminToken: true,
      autoOpenBrowser: false,
    },
    mcp: {
      host: '127.0.0.1',
      port: DEFAULT_MCP_PORT,
      authEnabled: true,
      maxBodyBytes: 4 * 1024 * 1024,
      maxSessions: 500,
    },
    kernel: {
      type: 'builtin',
      http: {
        url: '',
        bearerToken: '',
        headers: {},
        timeoutMs: 120000,
      },
      stdio: {
        command: '',
        args: [],
        cwd: '',
        env: {},
        timeoutMs: 120000,
      },
      gateway: {
        readOnlyOnly: false,
        disabledTools: [],
        approvalMode: 'upstream',
        approvalTimeoutSec: 60,
        serverName: '',
        annotationMode: 'upstream',
        readOnlyHintTools: [],
      },
    },
    slots: [],
    workspace: {
      root: resolvedWs,
      presets: [],
      mode: 'readonly',
      sandbox: true,
      sensitiveFilter: true,
      extraSensitivePatterns: [],
      skipDirs: ['.git', 'node_modules'],
      disabledTools: [],
      commandTimeoutMs: 30000,
      requireApproval: 'off',
      approvalTimeoutSec: 60,
      snapshotsEnabled: true,
      maxSnapshots: 100,
    },
    publishing: {
      provider: 'auto',
      publicBaseUrl: '',
      forcePublicOrigin: true,
      frp: {
        serverAddr: '',
        serverPort: 7000,
        proxyName: 'localmcp',
        proxyType: 'http',
        customDomain: '',
        remotePort: 0,
      },
      cloudflared: {
        tunnelToken: '',
        autoDownload: true,
      },
      ssh: {
        binPath: '',
      },
      tailscale: {
        binPath: '',
      },
    },
    oauth: {
      accessTokenTtlSec: 3600,
      refreshTokenTtlSec: 30 * 24 * 3600,
      authCodeTtlSec: 120,
    },
    logging: {
      auditEnabled: true,
      maxAuditLines: 2000,
    },
  };
}

function makeConfigError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function asIntInRange(value, fallback, min, max, fieldName, strict) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    if (strict) throw makeConfigError('INVALID_CONFIG', `${fieldName} 必须是 ${min} 到 ${max} 之间的整数`);
    return fallback;
  }
  return n;
}

function asStringList(value, fallback, { maxItems = 50, allowedSet = null } = {}) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    if (allowedSet && !allowedSet.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function asRawStringArray(value, fallback, { maxItems = 64 } = {}) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function asStringMap(value, fallback, { maxEntries = 64, headerMode = false, fieldName = 'map', strict = false } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...fallback };
  const out = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(value)) {
    const key = String(rawKey || '').trim();
    if (!key) continue;
    const val = rawVal === undefined || rawVal === null ? '' : String(rawVal);
    if (headerMode && (/[\r\n:]/.test(key) || /[\r\n]/.test(val))) {
      if (strict) throw makeConfigError('INVALID_CONFIG', `${fieldName} 包含非法 HTTP Header 字符: ${key}`);
      continue;
    }
    out[key] = val;
    count++;
    if (count >= maxEntries) break;
  }
  return out;
}

export function normalizeUpstreamHttpUrl(raw, { strict = false } = {}) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    if (strict) throw makeConfigError('INVALID_CONFIG', `上游 MCP URL 格式无效: ${s}（需要完整 http:// 或 https:// 地址）`);
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    if (strict) throw makeConfigError('INVALID_CONFIG', '上游 MCP URL 必须使用 http:// 或 https:// 协议');
    return '';
  }
  return u.toString();
}

export function normalizePublicOrigin(raw, { strict = false } = {}) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    if (strict) throw makeConfigError('INVALID_CONFIG', `公网地址格式无效: ${s}（需要完整 http:// 或 https:// 地址）`);
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    if (strict) throw makeConfigError('INVALID_CONFIG', '公网地址必须使用 https:// 或 http:// 协议');
    return '';
  }
  // Keep origin + optional path prefix without trailing slash; strip query/hash
  const cleanPath = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
  return `${u.origin}${cleanPath}`;
}

function expandHomeDir(p) {
  const s = typeof p === 'string' ? p.trim() : '';
  if (!s) return '';
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(os.homedir(), s.slice(1));
  }
  return s;
}

/**
 * Validates and normalizes a config object against defaults.
 * When strict=true, invalid user-supplied values throw INVALID_CONFIG.
 */
export function normalizeConfig(raw, { workspaceDir = process.cwd(), strict = false } = {}) {
  const def = createDefaultConfig({ workspaceDir });
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};

  const panelIn = (src.panel && typeof src.panel === 'object') ? src.panel : {};
  const mcpIn = (src.mcp && typeof src.mcp === 'object') ? src.mcp : {};
  const kernelIn = (src.kernel && typeof src.kernel === 'object') ? src.kernel : {};
  const kernelHttpIn = (kernelIn.http && typeof kernelIn.http === 'object') ? kernelIn.http : {};
  const kernelStdioIn = (kernelIn.stdio && typeof kernelIn.stdio === 'object') ? kernelIn.stdio : {};
  const kernelGwIn = (kernelIn.gateway && typeof kernelIn.gateway === 'object') ? kernelIn.gateway : {};
  const wsIn = (src.workspace && typeof src.workspace === 'object') ? src.workspace : {};
  const pubIn = (src.publishing && typeof src.publishing === 'object') ? src.publishing : {};
  const frpIn = (pubIn.frp && typeof pubIn.frp === 'object') ? pubIn.frp : {};
  const cfIn = (pubIn.cloudflared && typeof pubIn.cloudflared === 'object') ? pubIn.cloudflared : {};
  const sshIn = (pubIn.ssh && typeof pubIn.ssh === 'object') ? pubIn.ssh : {};
  const tsIn = (pubIn.tailscale && typeof pubIn.tailscale === 'object') ? pubIn.tailscale : {};
  const oauthIn = (src.oauth && typeof src.oauth === 'object') ? src.oauth : {};
  const logIn = (src.logging && typeof src.logging === 'object') ? src.logging : {};

  // Panel host must always stay loopback-only.
  const rawPanelHost = typeof panelIn.host === 'string' && panelIn.host.trim()
    ? panelIn.host.trim().toLowerCase()
    : def.panel.host;
  if (!LOOPBACK_HOSTS.has(rawPanelHost)) {
    if (strict) throw makeConfigError('INVALID_CONFIG', 'panel.host 只允许本机回环地址（127.0.0.1 / localhost / ::1）');
  }
  const panelHost = LOOPBACK_HOSTS.has(rawPanelHost) ? rawPanelHost : def.panel.host;
  const panelPort = asIntInRange(panelIn.port, def.panel.port, 0, 65535, 'panel.port', strict);

  const rawMcpHost = typeof mcpIn.host === 'string' && mcpIn.host.trim()
    ? mcpIn.host.trim()
    : def.mcp.host;
  if (/[\s/\\]/.test(rawMcpHost)) {
    if (strict) throw makeConfigError('INVALID_CONFIG', `mcp.host 格式无效: ${rawMcpHost}`);
  }
  const mcpHost = /[\s/\\]/.test(rawMcpHost) ? def.mcp.host : rawMcpHost;
  const mcpPort = asIntInRange(mcpIn.port, def.mcp.port, 0, 65535, 'mcp.port', strict);

  if (strict && panelPort > 0 && mcpPort > 0 && panelPort === mcpPort) {
    throw makeConfigError('INVALID_CONFIG', `管理面板端口 (${panelPort}) 不能与 MCP 服务端口 (${mcpPort}) 相同`);
  }

  const rawMode = typeof wsIn.mode === 'string' ? wsIn.mode.trim().toLowerCase() : def.workspace.mode;
  if (!MODES.includes(rawMode) && strict) {
    throw makeConfigError('INVALID_CONFIG', `workspace.mode 必须是 ${MODES.join(' / ')} 之一`);
  }
  const mode = MODES.includes(rawMode) ? rawMode : def.workspace.mode;

  const rawWsRoot = expandHomeDir(wsIn.root);
  const wsRoot = rawWsRoot ? path.resolve(rawWsRoot) : def.workspace.root;

  const rawProvider = typeof pubIn.provider === 'string' ? pubIn.provider.trim().toLowerCase() : def.publishing.provider;
  const providerAlias = rawProvider === 'cloudflared' ? 'quick' : (rawProvider === 'off' ? 'none' : rawProvider);
  if (!PUBLISHING_PROVIDERS.includes(providerAlias) && strict) {
    throw makeConfigError('INVALID_CONFIG', `publishing.provider 必须是 ${PUBLISHING_PROVIDERS.join(' / ')} 之一`);
  }
  const provider = PUBLISHING_PROVIDERS.includes(providerAlias) ? providerAlias : def.publishing.provider;

  const publicBaseUrl = normalizePublicOrigin(pubIn.publicBaseUrl, { strict });

  const rawProxyType = typeof frpIn.proxyType === 'string' ? frpIn.proxyType.trim().toLowerCase() : def.publishing.frp.proxyType;
  if (!FRP_PROXY_TYPES.includes(rawProxyType) && strict) {
    throw makeConfigError('INVALID_CONFIG', `publishing.frp.proxyType 必须是 ${FRP_PROXY_TYPES.join(' / ')} 之一`);
  }
  const proxyType = FRP_PROXY_TYPES.includes(rawProxyType) ? rawProxyType : def.publishing.frp.proxyType;

  const disabledTools = asStringList(wsIn.disabledTools, def.workspace.disabledTools, {
    maxItems: ALL_TOOL_NAMES.length,
    allowedSet: new Set(ALL_TOOL_NAMES),
  });

  const rawApproval = typeof wsIn.requireApproval === 'string' ? wsIn.requireApproval.trim().toLowerCase() : def.workspace.requireApproval;
  if (!APPROVAL_MODES.includes(rawApproval) && strict) {
    throw makeConfigError('INVALID_CONFIG', `workspace.requireApproval 必须是 ${APPROVAL_MODES.join(' / ')} 之一`);
  }
  const requireApproval = APPROVAL_MODES.includes(rawApproval) ? rawApproval : def.workspace.requireApproval;

  const presets = asStringList(wsIn.presets, def.workspace.presets, { maxItems: 30 })
    .map((p) => {
      const exp = expandHomeDir(p);
      return exp ? path.resolve(exp) : '';
    })
    .filter(Boolean);

  const rawKernelType = typeof kernelIn.type === 'string' ? kernelIn.type.trim().toLowerCase() : def.kernel.type;
  if (!KERNEL_TYPES.includes(rawKernelType) && strict) {
    throw makeConfigError('INVALID_CONFIG', `kernel.type 必须是 ${KERNEL_TYPES.join(' / ')} 之一`);
  }
  const kernelType = KERNEL_TYPES.includes(rawKernelType) ? rawKernelType : def.kernel.type;

  const rawExtApproval = typeof kernelGwIn.approvalMode === 'string'
    ? kernelGwIn.approvalMode.trim().toLowerCase()
    : def.kernel.gateway.approvalMode;
  if (!EXTERNAL_APPROVAL_MODES.includes(rawExtApproval) && strict) {
    throw makeConfigError('INVALID_CONFIG', `kernel.gateway.approvalMode 必须是 ${EXTERNAL_APPROVAL_MODES.join(' / ')} 之一`);
  }
  const extApprovalMode = EXTERNAL_APPROVAL_MODES.includes(rawExtApproval)
    ? rawExtApproval
    : def.kernel.gateway.approvalMode;

  const rawExtAnnotation = typeof kernelGwIn.annotationMode === 'string'
    ? kernelGwIn.annotationMode.trim().toLowerCase()
    : def.kernel.gateway.annotationMode;
  if (!EXTERNAL_ANNOTATION_MODES.includes(rawExtAnnotation) && strict) {
    throw makeConfigError('INVALID_CONFIG', `kernel.gateway.annotationMode 必须是 ${EXTERNAL_ANNOTATION_MODES.join(' / ')} 之一`);
  }
  const extAnnotationMode = EXTERNAL_ANNOTATION_MODES.includes(rawExtAnnotation)
    ? rawExtAnnotation
    : def.kernel.gateway.annotationMode;

  const kernelHttpUrl = normalizeUpstreamHttpUrl(kernelHttpIn.url, { strict });
  const rawStdioCwd = expandHomeDir(kernelStdioIn.cwd);
  const kernelStdioCwd = rawStdioCwd ? path.resolve(rawStdioCwd) : '';

  // Normalize additional named parallel slots (/r/<slotId>/mcp)
  const normalizedSlots = [];
  const seenSlotIds = new Set();
  if (Array.isArray(src.slots)) {
    for (const rawSlot of src.slots) {
      if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) continue;
      const rawId = typeof rawSlot.id === 'string' ? rawSlot.id.trim().toLowerCase() : '';
      if (!rawId || !SLOT_ID_RE.test(rawId) || RESERVED_SLOT_IDS.has(rawId)) {
        if (strict) throw makeConfigError('INVALID_CONFIG', `槽位 ID "${rawId}" 无效（仅支持字母、数字、下划线和短横线，且不能为保留字）`);
        continue;
      }
      if (seenSlotIds.has(rawId)) {
        if (strict) throw makeConfigError('INVALID_CONFIG', `槽位 ID "${rawId}" 重复`);
        continue;
      }
      // Reject oversized files on load too, so a subsequent save cannot silently drop routes.
      if (normalizedSlots.length >= MAX_SLOTS) {
        throw makeConfigError('INVALID_CONFIG', `最多支持 ${MAX_SLOTS} 个并行路由插槽`);
      }
      seenSlotIds.add(rawId);
      const skIn = (rawSlot.kernel && typeof rawSlot.kernel === 'object') ? rawSlot.kernel : {};
      const skHttpIn = (skIn.http && typeof skIn.http === 'object') ? skIn.http : {};
      const skStdioIn = (skIn.stdio && typeof skIn.stdio === 'object') ? skIn.stdio : {};
      const skGwIn = (skIn.gateway && typeof skIn.gateway === 'object') ? skIn.gateway : {};

      const rawSkType = typeof skIn.type === 'string' ? skIn.type.trim().toLowerCase() : 'http';
      if (!KERNEL_TYPES.includes(rawSkType) && strict) {
        throw makeConfigError('INVALID_CONFIG', `slots[${rawId}].kernel.type 必须是 ${KERNEL_TYPES.join(' / ')} 之一`);
      }
      const skType = KERNEL_TYPES.includes(rawSkType) ? rawSkType : 'http';

      const rawSkMode = typeof skIn.mode === 'string' ? skIn.mode.trim().toLowerCase() : 'readonly';
      if (!MODES.includes(rawSkMode) && strict) {
        throw makeConfigError('INVALID_CONFIG', `slots[${rawId}].kernel.mode 必须是 ${MODES.join(' / ')} 之一`);
      }
      const skMode = MODES.includes(rawSkMode) ? rawSkMode : 'readonly';

      const rawSkApproval = typeof skGwIn.approvalMode === 'string' ? skGwIn.approvalMode.trim().toLowerCase() : 'upstream';
      if (!EXTERNAL_APPROVAL_MODES.includes(rawSkApproval) && strict) {
        throw makeConfigError('INVALID_CONFIG', `slots[${rawId}].kernel.gateway.approvalMode 必须是 ${EXTERNAL_APPROVAL_MODES.join(' / ')} 之一`);
      }
      const skApproval = EXTERNAL_APPROVAL_MODES.includes(rawSkApproval) ? rawSkApproval : 'upstream';

      const rawSkAnnotation = typeof skGwIn.annotationMode === 'string' ? skGwIn.annotationMode.trim().toLowerCase() : 'upstream';
      if (!EXTERNAL_ANNOTATION_MODES.includes(rawSkAnnotation) && strict) {
        throw makeConfigError('INVALID_CONFIG', `slots[${rawId}].kernel.gateway.annotationMode 必须是 ${EXTERNAL_ANNOTATION_MODES.join(' / ')} 之一`);
      }
      const skAnnotation = EXTERNAL_ANNOTATION_MODES.includes(rawSkAnnotation) ? rawSkAnnotation : 'upstream';

      const rawSkWsRoot = expandHomeDir(skIn.workspaceRoot);
      const skWsRoot = rawSkWsRoot ? path.resolve(rawSkWsRoot) : wsRoot;
      const skHttpUrl = normalizeUpstreamHttpUrl(skHttpIn.url, { strict });
      const rawSkStdioCwd = expandHomeDir(skStdioIn.cwd);
      const skStdioCwd = rawSkStdioCwd ? path.resolve(rawSkStdioCwd) : '';
      const label = typeof rawSlot.label === 'string' && rawSlot.label.trim()
        ? rawSlot.label.trim().slice(0, 40)
        : `槽位 ${rawId}`;

      normalizedSlots.push({
        id: rawId,
        label,
        enabled: rawSlot.enabled !== false,
        kernel: {
          type: skType,
          workspaceRoot: skWsRoot,
          mode: skMode,
          http: {
            url: skHttpUrl,
            bearerToken: typeof skHttpIn.bearerToken === 'string' ? skHttpIn.bearerToken.trim() : '',
            headers: asStringMap(skHttpIn.headers, {}, { maxEntries: 32, headerMode: true, fieldName: `slots[${rawId}].kernel.http.headers`, strict }),
            timeoutMs: asIntInRange(skHttpIn.timeoutMs, 120000, 3000, 600000, `slots[${rawId}].kernel.http.timeoutMs`, strict),
          },
          stdio: {
            command: typeof skStdioIn.command === 'string' ? skStdioIn.command.trim() : '',
            args: asRawStringArray(skStdioIn.args, [], { maxItems: 64 }),
            cwd: skStdioCwd,
            env: asStringMap(skStdioIn.env, {}, { maxEntries: 64, fieldName: `slots[${rawId}].kernel.stdio.env`, strict }),
            timeoutMs: asIntInRange(skStdioIn.timeoutMs, 120000, 3000, 600000, `slots[${rawId}].kernel.stdio.timeoutMs`, strict),
          },
          gateway: {
            readOnlyOnly: Boolean(skGwIn.readOnlyOnly),
            disabledTools: asStringList(skGwIn.disabledTools, [], { maxItems: 500 }),
            approvalMode: skApproval,
            approvalTimeoutSec: asIntInRange(skGwIn.approvalTimeoutSec, 60, 15, 300, `slots[${rawId}].kernel.gateway.approvalTimeoutSec`, strict),
            serverName: typeof skGwIn.serverName === 'string' ? skGwIn.serverName.trim().slice(0, 80) : '',
            annotationMode: skAnnotation,
            readOnlyHintTools: asStringList(skGwIn.readOnlyHintTools, [], { maxItems: 500 }),
          },
        },
      });
    }
  }

  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    panel: {
      host: panelHost,
      port: panelPort,
      persistAdminToken: panelIn.persistAdminToken !== undefined ? Boolean(panelIn.persistAdminToken) : def.panel.persistAdminToken,
      autoOpenBrowser: panelIn.autoOpenBrowser !== undefined ? Boolean(panelIn.autoOpenBrowser) : def.panel.autoOpenBrowser,
    },
    mcp: {
      host: mcpHost,
      port: mcpPort,
      authEnabled: mcpIn.authEnabled !== undefined ? Boolean(mcpIn.authEnabled) : def.mcp.authEnabled,
      maxBodyBytes: asIntInRange(mcpIn.maxBodyBytes, def.mcp.maxBodyBytes, 64 * 1024, 64 * 1024 * 1024, 'mcp.maxBodyBytes', strict),
      maxSessions: asIntInRange(mcpIn.maxSessions, def.mcp.maxSessions, 10, 5000, 'mcp.maxSessions', strict),
    },
    kernel: {
      type: kernelType,
      http: {
        url: kernelHttpUrl,
        bearerToken: typeof kernelHttpIn.bearerToken === 'string' ? kernelHttpIn.bearerToken.trim() : def.kernel.http.bearerToken,
        headers: asStringMap(kernelHttpIn.headers, def.kernel.http.headers, { maxEntries: 32, headerMode: true, fieldName: 'kernel.http.headers', strict }),
        timeoutMs: asIntInRange(kernelHttpIn.timeoutMs, def.kernel.http.timeoutMs, 3000, 600000, 'kernel.http.timeoutMs', strict),
      },
      stdio: {
        command: typeof kernelStdioIn.command === 'string' ? kernelStdioIn.command.trim() : def.kernel.stdio.command,
        args: asRawStringArray(kernelStdioIn.args, def.kernel.stdio.args, { maxItems: 64 }),
        cwd: kernelStdioCwd,
        env: asStringMap(kernelStdioIn.env, def.kernel.stdio.env, { maxEntries: 64, fieldName: 'kernel.stdio.env', strict }),
        timeoutMs: asIntInRange(kernelStdioIn.timeoutMs, def.kernel.stdio.timeoutMs, 3000, 600000, 'kernel.stdio.timeoutMs', strict),
      },
      gateway: {
        readOnlyOnly: kernelGwIn.readOnlyOnly !== undefined ? Boolean(kernelGwIn.readOnlyOnly) : def.kernel.gateway.readOnlyOnly,
        disabledTools: asStringList(kernelGwIn.disabledTools, def.kernel.gateway.disabledTools, { maxItems: 500 }),
        approvalMode: extApprovalMode,
        approvalTimeoutSec: asIntInRange(kernelGwIn.approvalTimeoutSec, def.kernel.gateway.approvalTimeoutSec, 15, 300, 'kernel.gateway.approvalTimeoutSec', strict),
        serverName: typeof kernelGwIn.serverName === 'string' ? kernelGwIn.serverName.trim().slice(0, 80) : def.kernel.gateway.serverName,
        annotationMode: extAnnotationMode,
        readOnlyHintTools: asStringList(kernelGwIn.readOnlyHintTools, def.kernel.gateway.readOnlyHintTools, { maxItems: 500 }),
      },
    },
    slots: normalizedSlots,
    workspace: {
      root: wsRoot,
      presets: Array.from(new Set(presets)),
      mode,
      sandbox: wsIn.sandbox !== undefined ? Boolean(wsIn.sandbox) : def.workspace.sandbox,
      sensitiveFilter: wsIn.sensitiveFilter !== undefined ? Boolean(wsIn.sensitiveFilter) : def.workspace.sensitiveFilter,
      extraSensitivePatterns: asStringList(wsIn.extraSensitivePatterns, def.workspace.extraSensitivePatterns, { maxItems: 100 }),
      skipDirs: asStringList(wsIn.skipDirs, def.workspace.skipDirs, { maxItems: 100 }),
      disabledTools,
      commandTimeoutMs: asIntInRange(wsIn.commandTimeoutMs, def.workspace.commandTimeoutMs, 1000, 300000, 'workspace.commandTimeoutMs', strict),
      requireApproval,
      approvalTimeoutSec: asIntInRange(wsIn.approvalTimeoutSec, def.workspace.approvalTimeoutSec, 15, 300, 'workspace.approvalTimeoutSec', strict),
      snapshotsEnabled: wsIn.snapshotsEnabled !== undefined ? Boolean(wsIn.snapshotsEnabled) : def.workspace.snapshotsEnabled,
      maxSnapshots: asIntInRange(wsIn.maxSnapshots, def.workspace.maxSnapshots, 10, 1000, 'workspace.maxSnapshots', strict),
    },
    publishing: {
      provider,
      publicBaseUrl,
      forcePublicOrigin: pubIn.forcePublicOrigin !== undefined ? Boolean(pubIn.forcePublicOrigin) : def.publishing.forcePublicOrigin,
      frp: {
        serverAddr: typeof frpIn.serverAddr === 'string' ? frpIn.serverAddr.trim() : def.publishing.frp.serverAddr,
        serverPort: asIntInRange(frpIn.serverPort, def.publishing.frp.serverPort, 1, 65535, 'publishing.frp.serverPort', strict),
        proxyName: typeof frpIn.proxyName === 'string' && frpIn.proxyName.trim() ? frpIn.proxyName.trim() : def.publishing.frp.proxyName,
        proxyType,
        customDomain: typeof frpIn.customDomain === 'string' ? frpIn.customDomain.trim() : def.publishing.frp.customDomain,
        remotePort: asIntInRange(frpIn.remotePort, def.publishing.frp.remotePort, 0, 65535, 'publishing.frp.remotePort', strict),
      },
      cloudflared: {
        tunnelToken: typeof cfIn.tunnelToken === 'string' ? cfIn.tunnelToken.trim() : def.publishing.cloudflared.tunnelToken,
        autoDownload: cfIn.autoDownload !== undefined ? Boolean(cfIn.autoDownload) : def.publishing.cloudflared.autoDownload,
      },
      ssh: {
        binPath: typeof sshIn.binPath === 'string' ? sshIn.binPath.trim() : def.publishing.ssh.binPath,
      },
      tailscale: {
        binPath: typeof tsIn.binPath === 'string' ? tsIn.binPath.trim() : def.publishing.tailscale.binPath,
      },
    },
    oauth: {
      accessTokenTtlSec: asIntInRange(oauthIn.accessTokenTtlSec, def.oauth.accessTokenTtlSec, 60, 86400 * 30, 'oauth.accessTokenTtlSec', strict),
      refreshTokenTtlSec: asIntInRange(oauthIn.refreshTokenTtlSec, def.oauth.refreshTokenTtlSec, 300, 86400 * 365, 'oauth.refreshTokenTtlSec', strict),
      authCodeTtlSec: asIntInRange(oauthIn.authCodeTtlSec, def.oauth.authCodeTtlSec, 30, 600, 'oauth.authCodeTtlSec', strict),
    },
    logging: {
      auditEnabled: logIn.auditEnabled !== undefined ? Boolean(logIn.auditEnabled) : def.logging.auditEnabled,
      maxAuditLines: asIntInRange(logIn.maxAuditLines, def.logging.maxAuditLines, 50, 50000, 'logging.maxAuditLines', strict),
    },
  };
}

const REPLACE_MAP_KEYS = new Set(['headers', 'env']);

function deepMergeObjects(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (!REPLACE_MAP_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMergeObjects(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function mergeConfigPatch(current, patch, options = {}) {
  const merged = deepMergeObjects(current, patch);
  return normalizeConfig(merged, { ...options, strict: true });
}

export function loadConfig(stateDir, { workspaceDir = process.cwd(), configPath } = {}) {
  const file = configPath ? path.resolve(configPath) : configFilePath(stateDir);
  if (!fs.existsSync(file)) {
    return {
      path: file,
      exists: false,
      config: createDefaultConfig({ workspaceDir }),
    };
  }
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw makeConfigError('CONFIG_PARSE_ERROR', `无法解析配置文件 ${file}: ${err.message}`);
  }
  return {
    path: file,
    exists: true,
    config: (() => {
      const cfg = normalizeConfig(parsed, { workspaceDir, strict: false });
      // Security invariant: disabling path sandbox or sensitive path filter is
      // strictly session-only and always recovers to enabled on restart.
      cfg.workspace.sandbox = true;
      cfg.workspace.sensitiveFilter = true;
      return cfg;
    })(),
  };
}

export function saveConfig(stateDir, config, { configPath, workspaceDir } = {}) {
  const file = configPath ? path.resolve(configPath) : configFilePath(stateDir);
  const normalized = normalizeConfig(config, { workspaceDir: workspaceDir || (config && config.workspace && config.workspace.root) || process.cwd(), strict: true });
  // Never persist disabled safety guards (sandbox=false / sensitiveFilter=false)
  // to config.json; they remain in-memory only for the current session.
  const diskCopy = JSON.parse(JSON.stringify(normalized));
  diskCopy.workspace.sandbox = true;
  diskCopy.workspace.sensitiveFilter = true;
  atomicWriteFile(file, JSON.stringify(diskCopy, null, 2) + '\n', 0o600);
  return { path: file, config: normalized };
}

const PURE_ENV_PLACEHOLDER_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}$/;

function redactSecretOrKeepPlaceholder(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return PURE_ENV_PLACEHOLDER_RE.test(s) ? s : '';
}

function sanitizeEnvMapForExport(envMap) {
  if (!envMap || typeof envMap !== 'object') return {};
  const kept = {};
  for (const [k, v] of Object.entries(envMap)) {
    const s = typeof v === 'string' ? v.trim() : '';
    if (PURE_ENV_PLACEHOLDER_RE.test(s)) kept[k] = s;
  }
  return kept;
}

export function sanitizeConfigForExport(config) {
  const clone = JSON.parse(JSON.stringify(config));
  if (clone.publishing && clone.publishing.cloudflared) {
    clone.publishing.cloudflared.tunnelToken = '';
  }
  if (clone.kernel) {
    if (clone.kernel.http) {
      clone.kernel.http.bearerToken = redactSecretOrKeepPlaceholder(clone.kernel.http.bearerToken);
      if (clone.kernel.http.headers && typeof clone.kernel.http.headers === 'object') {
        for (const k of Object.keys(clone.kernel.http.headers)) {
          if (/auth|token|key|secret|cookie|pass/i.test(k)) {
            clone.kernel.http.headers[k] = redactSecretOrKeepPlaceholder(clone.kernel.http.headers[k]);
          }
        }
      }
    }
    if (clone.kernel.stdio && clone.kernel.stdio.env) {
      clone.kernel.stdio.env = sanitizeEnvMapForExport(clone.kernel.stdio.env);
    }
  }
  if (Array.isArray(clone.slots)) {
    for (const slot of clone.slots) {
      if (!slot || !slot.kernel) continue;
      if (slot.kernel.http) {
        slot.kernel.http.bearerToken = redactSecretOrKeepPlaceholder(slot.kernel.http.bearerToken);
        if (slot.kernel.http.headers && typeof slot.kernel.http.headers === 'object') {
          for (const k of Object.keys(slot.kernel.http.headers)) {
            if (/auth|token|key|secret|cookie|pass/i.test(k)) {
              slot.kernel.http.headers[k] = redactSecretOrKeepPlaceholder(slot.kernel.http.headers[k]);
            }
          }
        }
      }
      if (slot.kernel.stdio && slot.kernel.stdio.env) {
        slot.kernel.stdio.env = sanitizeEnvMapForExport(slot.kernel.stdio.env);
      }
    }
  }
  return clone;
}

/**
 * Classifies differences between two normalized configs into:
 *   - hot: applied immediately without restarting MCP
 *   - mcpRestart: requires restarting the MCP data-plane server / publishing tunnel
 *   - panelRestart: requires restarting the control-plane panel process
 */
export function classifyConfigChanges(prev, next) {
  const hot = [];
  const mcpRestart = [];
  const panelRestart = [];

  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  if (!eq(prev.panel.host, next.panel.host)) panelRestart.push('panel.host');
  if (!eq(prev.panel.port, next.panel.port)) panelRestart.push('panel.port');
  if (!eq(prev.panel.persistAdminToken, next.panel.persistAdminToken)) hot.push('panel.persistAdminToken');
  if (!eq(prev.panel.autoOpenBrowser, next.panel.autoOpenBrowser)) hot.push('panel.autoOpenBrowser');

  if (!eq(prev.mcp.host, next.mcp.host)) mcpRestart.push('mcp.host');
  if (!eq(prev.mcp.port, next.mcp.port)) mcpRestart.push('mcp.port');
  if (!eq(prev.mcp.authEnabled, next.mcp.authEnabled)) mcpRestart.push('mcp.authEnabled');
  if (!eq(prev.mcp.maxBodyBytes, next.mcp.maxBodyBytes)) mcpRestart.push('mcp.maxBodyBytes');
  if (!eq(prev.mcp.maxSessions, next.mcp.maxSessions)) mcpRestart.push('mcp.maxSessions');

  if (!eq(prev.kernel && prev.kernel.type, next.kernel && next.kernel.type)) mcpRestart.push('kernel.type');
  if (!eq(prev.kernel && prev.kernel.http, next.kernel && next.kernel.http)) mcpRestart.push('kernel.http');
  if (!eq(prev.kernel && prev.kernel.stdio, next.kernel && next.kernel.stdio)) mcpRestart.push('kernel.stdio');
  if (!eq(prev.kernel && prev.kernel.gateway && prev.kernel.gateway.serverName, next.kernel && next.kernel.gateway && next.kernel.gateway.serverName)) {
    mcpRestart.push('kernel.gateway.serverName');
  }
  if (!eq(prev.kernel && prev.kernel.gateway, next.kernel && next.kernel.gateway)) hot.push('kernel.gateway');
  if (!eq(prev.slots, next.slots)) hot.push('slots');

  if (!eq(prev.publishing.provider, next.publishing.provider)) mcpRestart.push('publishing.provider');
  if (!eq(prev.publishing.publicBaseUrl, next.publishing.publicBaseUrl)) mcpRestart.push('publishing.publicBaseUrl');
  if (!eq(prev.publishing.forcePublicOrigin, next.publishing.forcePublicOrigin)) mcpRestart.push('publishing.forcePublicOrigin');
  if (!eq(prev.publishing.cloudflared, next.publishing.cloudflared)) mcpRestart.push('publishing.cloudflared');
  if (!eq(prev.publishing.ssh, next.publishing.ssh)) mcpRestart.push('publishing.ssh');
  if (!eq(prev.publishing.tailscale, next.publishing.tailscale)) mcpRestart.push('publishing.tailscale');
  if (!eq(prev.publishing.frp, next.publishing.frp)) hot.push('publishing.frp');

  if (!eq(prev.workspace, next.workspace)) hot.push('workspace');
  if (!eq(prev.oauth, next.oauth)) hot.push('oauth');
  if (!eq(prev.logging, next.logging)) hot.push('logging');

  return { hot, mcpRestart, panelRestart };
}

/**
 * Generates a ready-to-use frpc.toml snippet matching the user's current FRP
 * and MCP port settings (LocalMCP does not spawn frpc itself).
 */
export function buildFrpcToml(config) {
  const mcpPort = (config.mcp && config.mcp.port > 0) ? config.mcp.port : DEFAULT_MCP_PORT;
  const frp = (config.publishing && config.publishing.frp) || {};
  const serverAddr = frp.serverAddr || 'frp.example.com';
  const serverPort = frp.serverPort || 7000;
  const proxyName = frp.proxyName || 'localmcp';
  const proxyType = frp.proxyType || 'http';
  const customDomain = frp.customDomain || (() => {
    try {
      return config.publishing && config.publishing.publicBaseUrl
        ? new URL(config.publishing.publicBaseUrl).hostname
        : 'mcp.example.com';
    } catch (_) {
      return 'mcp.example.com';
    }
  })();

  const lines = [
    '# LocalMCP frpc 配置参考（请合并到你本机的 frpc.toml）',
    `serverAddr = "${serverAddr}"`,
    `serverPort = ${serverPort}`,
    '',
    'auth.method = "token"',
    'auth.token = "<请填写你的 frps auth.token>"',
    '',
    '[[proxies]]',
    `name = "${proxyName}"`,
    `type = "${proxyType}"`,
    'localIP = "127.0.0.1"',
    `localPort = ${mcpPort}`,
  ];
  if (proxyType === 'tcp') {
    lines.push(`remotePort = ${frp.remotePort || 18766}`);
  } else {
    lines.push(`customDomains = ["${customDomain}"]`);
  }
  lines.push('');
  return lines.join('\n');
}

// ----- Persistent Admin Token ------------------------------------------------

export function loadOrCreateAdminToken(stateDir, { persist = true } = {}) {
  if (!persist) return crypto.randomBytes(24).toString('base64url');
  const file = adminTokenFilePath(stateDir);
  try {
    if (fs.existsSync(file)) {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{32,}$/.test(existing)) return existing;
    }
  } catch (_) { /* regenerate below */ }

  const token = crypto.randomBytes(24).toString('base64url');
  try {
    atomicWriteFile(file, token + '\n', 0o600);
  } catch (_) { /* best-effort */ }
  return token;
}

export function rotateAdminToken(stateDir, { persist = true } = {}) {
  const token = crypto.randomBytes(24).toString('base64url');
  if (persist) {
    atomicWriteFile(adminTokenFilePath(stateDir), token + '\n', 0o600);
  }
  return token;
}
