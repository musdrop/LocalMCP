#!/usr/bin/env node
// LocalMCP CLI — decoupled local Web Admin Panel + start/stop Workspace MCP host,
// persistent config.json, external FRP / tunnel support, and admin subcommands.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

import { VERSION, defaultStateDir, startLocalMcpHost } from './app.mjs';
import { PUBLISHING_PROVIDERS, loadConfig, saveConfig, normalizeConfig } from './config.mjs';
import { MODES } from './tools.mjs';
import { findCommand, findInstalledCloudflared, detectTailscaleStatus } from './tunnel.mjs';
import { adminApi, requireRuntime } from './client.mjs';
import { readRuntimeState } from './runtime.mjs';
import { supervise, launchHost, watchChannel, requestWatchdogStop } from './watchdog.mjs';
import { parseMcpServersJson, mergeSlotImport } from './ui/mcp-json.js';
import { enableAutostart, disableAutostart, getAutostartStatus } from './autostart.mjs';
import { fileURLToPath } from 'node:url';

const HELP = `
LocalMCP v${VERSION} — 本地管理后台 + 可配置公网发布（FRP / 隧道）

用法:
  localmcp [面板选项]               默认：仅启动本地 Web 管理面板（MCP 待机，可在面板内启动）
  localmcp panel [面板选项]         同上，仅启动本地 Web 管理面板
  localmcp start [启动选项]         启动管理面板并立即启动 MCP 服务（也可用 localmcp --start）
  localmcp daemon <start|stop|status|logs>
                                    后台无窗口常驻运行（start 默认同时拉起 MCP）
  localmcp mcp <start|stop|restart> 控制运行中后台里的 MCP 服务启停/重启
  localmcp pause / resume / kill    暂停/恢复 MCP（不断隧道），或触发紧急熔断
  localmcp status [--json]          查看运行中实例的状态（面板、MCP、公网地址、工作区与模式）
  localmcp use [目录]               热切换运行中实例的工作区（同步保存到 config.json）
  localmcp mode <readonly|write|full> [--ttl <分钟>]
                                    热切换权限模式（可附 --ttl 到期自动回退只读）
  localmcp sandbox <on|off> [--ttl <分钟>]   临时开关路径沙箱（仅本次运行有效，重启管理后台后自动恢复）
  localmcp sensitive <on|off> [--ttl <分钟>] 临时开关敏感路径过滤（仅本次运行有效，重启管理后台后自动恢复）
  localmcp reconnect                请求运行中实例立即重连托管隧道
  localmcp import <mcp.json> [--config <文件>] [--overwrite] [--dry-run] [--json]
                                    导入 Cursor / Claude / VS Code 的 mcpServers JSON 为并行插槽
  localmcp autostart <on|off|status> [--panel-only] [--json]
                                    配置当前用户的开机自启（Windows 注册表 / macOS LaunchAgent / Linux systemd）
  localmcp doctor [--json]          自检 Node、工作区、配置、状态目录与运行实例
  localmcp help                     显示帮助
  localmcp version                  显示版本号

启动与面板选项:
      --start                   直接启动 MCP 服务（等同于子命令 start）
      --panel-port <端口>       管理面板本地监听端口（默认从 config.json 读取，初始 18765）
      --config <文件>           指定配置文件路径（默认: <stateDir>/config.json）
      --state-dir <目录>        状态目录（默认: ${defaultStateDir()}）
      --open                    启动后在默认浏览器打开本地管理面板
      --watchdog                独立进程守护，连续约 60 秒无响应时自动恢复
      --save                    将本次命令行覆盖的参数写回 config.json

MCP 与公网覆盖选项（主要用于 start / --start）:
  -w, --workspace <目录>        暴露给网页 AI 的工作区根目录
      --host <地址>             MCP 监听地址（默认 127.0.0.1）
      --port <端口>             MCP 监听端口（默认 8766，0 表示自动选择）
      --read-only               只读模式：仅列出/搜索/读取文件
      --allow-write             写入模式：允许 write_file / edit_file / apply_patch
      --allow-shell             完整模式：再允许 run_command（谨慎）
      --allow-sensitive         关闭敏感路径过滤（不建议）
      --no-sandbox              关闭路径沙箱（不建议）
      --no-auth                 关闭 MCP 认证（公网暴露时切勿使用）
      --no-tunnel               仅本机模式（等同于 --tunnel none）
      --tunnel <auto|external|tailscale|quick|named|ssh|none>
                                公网发布方式（auto 自动选择隧道，tailscale 需安装并登录）
      --ttl <分钟>              配合 mode / sandbox / sensitive 使用，到期自动恢复安全状态
      --panel-only              配合 daemon start 使用：仅后台启动管理面板（不自动拉起 MCP）
      --public-url <url>        公网基地址（如 https://mcp.example.com）
      --tunnel-token <token>    Cloudflare Named Tunnel token（或 LOCALMCP_TUNNEL_TOKEN）
      --no-download             不自动下载 cloudflared
  -h, --help                    显示帮助
  -v, --version                 显示版本号

示例:
  localmcp --open                                       # 仅启动 Web 管理后台并打开浏览器
  localmcp start --workspace . --port 8766              # 启动后台并立即启动 MCP（固定 8766 端口）
  localmcp --start --tunnel external --public-url https://mcp.example.com --save
  localmcp mcp stop                                     # 停止 MCP 服务（保持管理面板在线）
  localmcp status
`;

function parseArgs(argv) {
  const COMMANDS = new Set(['panel', 'start', 'daemon', 'mcp', 'pause', 'resume', 'kill', 'use', 'mode', 'sandbox', 'sensitive', 'status', 'reconnect', 'import', 'autostart', 'doctor', 'help', 'version']);
  const opts = {
    command: 'panel', // default: panel-only when no explicit start command/flag is provided
    explicitStart: false,
    workspace: undefined,
    host: undefined,
    port: undefined,
    panelPort: undefined,
    mode: undefined,
    tunnel: undefined,
    tunnelToken: undefined,
    publicUrl: undefined,
    stateDir: undefined,
    configPath: undefined,
    autoDownload: undefined,
    sandbox: undefined,
    allowSensitive: undefined,
    noAuth: undefined,
    ttlMinutes: undefined,
    panelOnly: false,
    overwrite: false,
    dryRun: false,
    save: false,
    open: false,
    json: false,
    help: false,
    version: false,
    positionals: [],
  };
  const args = argv.slice();
  if (args[0] && !args[0].startsWith('-')) {
    if (!COMMANDS.has(args[0])) throw new Error(`未知命令: ${args[0]}`);
    opts.command = args.shift();
    if (opts.command === 'start') opts.explicitStart = true;
  }

  const takeValue = (name, inlineValue) => {
    if (inlineValue !== undefined) return inlineValue;
    const nxt = args.shift();
    if (nxt === undefined || nxt.startsWith('--')) throw new Error(`缺少参数值: ${name}`);
    return nxt;
  };

  while (args.length) {
    const raw = args.shift();
    if (!raw.startsWith('-')) {
      opts.positionals.push(raw);
      continue;
    }
    let name = raw;
    let inlineValue;
    const eq = raw.indexOf('=');
    if (raw.startsWith('-') && eq > 0) {
      name = raw.slice(0, eq);
      inlineValue = raw.slice(eq + 1);
    }
    switch (name) {
      case '--start':
        opts.explicitStart = true;
        if (opts.command === 'panel') opts.command = 'start';
        break;
      case '-w': case '--workspace':
        opts.workspace = takeValue(name, inlineValue);
        break;
      case '--host':
        opts.host = takeValue(name, inlineValue);
        break;
      case '--port': {
        const v = takeValue(name, inlineValue);
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`无效 MCP 端口: ${v}`);
        opts.port = n;
        break;
      }
      case '--panel-port': {
        const v = takeValue(name, inlineValue);
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`无效面板端口: ${v}`);
        opts.panelPort = n;
        break;
      }
      case '--config':
        opts.configPath = takeValue(name, inlineValue);
        break;
      case '--save':
        opts.save = true;
        break;
      case '--read-only':
        opts.mode = 'readonly';
        break;
      case '--allow-write':
        if (opts.mode !== 'full') opts.mode = 'write';
        break;
      case '--allow-shell':
        opts.mode = 'full';
        break;
      case '--allow-sensitive':
        opts.allowSensitive = true;
        break;
      case '--no-sandbox':
        opts.sandbox = false;
        break;
      case '--no-auth':
        opts.noAuth = true;
        break;
      case '--open':
        opts.open = true;
        break;
      case '--watchdog':
        opts.watchdog = true;
        break;
      case '--json':
        opts.json = true;
        break;
      case '--no-tunnel':
        opts.tunnel = 'none';
        break;
      case '--tunnel': {
        const v = takeValue(name, inlineValue).toLowerCase();
        if (!PUBLISHING_PROVIDERS.includes(v)) {
          throw new Error(`无效发布方式: ${v}（可选: ${PUBLISHING_PROVIDERS.join(' | ')}）`);
        }
        opts.tunnel = v;
        break;
      }
      case '--tunnel-token':
        opts.tunnelToken = takeValue(name, inlineValue);
        break;
      case '--public-url':
        opts.publicUrl = takeValue(name, inlineValue);
        break;
      case '--state-dir':
        opts.stateDir = takeValue(name, inlineValue);
        break;
      case '--no-download':
        opts.autoDownload = false;
        break;
      case '--ttl': {
        const v = takeValue(name, inlineValue);
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0 || n > 1440) throw new Error(`无效 --ttl 分钟数: ${v}（范围 1–1440）`);
        opts.ttlMinutes = Math.trunc(n);
        break;
      }
      case '--panel-only':
        opts.panelOnly = true;
        break;
      case '--overwrite':
        opts.overwrite = true;
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '-h': case '--help':
        opts.help = true;
        break;
      case '-v': case '--version':
        opts.version = true;
        break;
      default:
        throw new Error(`未知参数: ${raw}`);
    }
  }
  return opts;
}

const MODE_LABEL = {
  readonly: 'readonly（只读：仅列出/搜索/读取）',
  write: 'write（可读写工作区文件，命令执行关闭）',
  full: 'full（可读写文件 + 可执行命令，谨慎使用）',
};

function buildOverridesFromOpts(opts) {
  const overrides = {};
  if (opts.panelPort !== undefined) {
    overrides.panel = { ...(overrides.panel || {}), port: opts.panelPort };
  }
  if (opts.host !== undefined) {
    overrides.mcp = { ...(overrides.mcp || {}), host: opts.host };
  }
  if (opts.port !== undefined) {
    overrides.mcp = { ...(overrides.mcp || {}), port: opts.port };
  }
  if (opts.noAuth === true) {
    overrides.mcp = { ...(overrides.mcp || {}), authEnabled: false };
  }
  if (opts.workspace !== undefined) {
    overrides.workspace = { ...(overrides.workspace || {}), root: path.resolve(opts.workspace) };
  }
  if (opts.mode !== undefined) {
    overrides.workspace = { ...(overrides.workspace || {}), mode: opts.mode };
  }
  if (opts.sandbox === false) {
    overrides.workspace = { ...(overrides.workspace || {}), sandbox: false };
  }
  if (opts.allowSensitive === true) {
    overrides.workspace = { ...(overrides.workspace || {}), sensitiveFilter: false };
  }
  if (opts.tunnel !== undefined) {
    overrides.publishing = { ...(overrides.publishing || {}), provider: opts.tunnel };
  }
  if (opts.publicUrl !== undefined) {
    overrides.publishing = { ...(overrides.publishing || {}), publicBaseUrl: opts.publicUrl };
  }
  if (opts.tunnelToken !== undefined || opts.autoDownload !== undefined) {
    overrides.publishing = {
      ...(overrides.publishing || {}),
      cloudflared: {
        ...(opts.tunnelToken !== undefined ? { tunnelToken: opts.tunnelToken } : {}),
        ...(opts.autoDownload !== undefined ? { autoDownload: opts.autoDownload } : {}),
      },
    };
  }
  return Object.keys(overrides).length > 0 ? overrides : null;
}

function printHostBanner(host, autoStartMcp) {
  const st = host.getStatus();
  const mcp = st.mcp || {};
  const tunnel = st.tunnel || {};
  console.log('');
  console.log('='.repeat(72));
  console.log(`  LocalMCP v${VERSION} — 本地管理后台${autoStartMcp ? ' + MCP 服务' : '（仅面板待机）'}`);
  console.log('='.repeat(72));
  console.log(`  管理后台    : ${host.dashboardUrl}`);
  console.log(`  收藏夹地址  : ${host.panelBaseUrl}/panel（Admin Token 已持久化保存）`);
  console.log(`  配置文件    : ${host.configPath}`);
  console.log(`  状态目录    : ${host.stateDir}`);
  console.log(`  工作区      : ${st.workspaceRoot}`);
  console.log(`  权限模式    : ${MODE_LABEL[st.mode] || st.mode}`);
  console.log(`  Owner Token : ${st.ownerToken || '(未启用认证)'}`);
  console.log('-'.repeat(72));
  if (mcp.running) {
    console.log(`  MCP 状态    : 运行中 (${mcp.endpointUrl})`);
    console.log(`  本地健康    : ${mcp.healthUrl}`);
    if (tunnel.publicMcpUrl) {
      console.log(`  公网 MCP URL: ${tunnel.publicMcpUrl}（发布方式: ${tunnel.provider}）`);
    } else if (tunnel.provider === 'external') {
      console.log('  公网发布    : 外部 FRP/反代模式（请在管理后台填写你的公网 HTTPS 地址）');
    } else if (tunnel.enabled === false) {
      console.log('  公网发布    : 未启用（仅本机 127.0.0.1 可访问）');
    } else {
      console.log(`  隧道状态    : ${tunnel.state}${tunnel.lastError ? `（${tunnel.lastError}）` : ''}`);
    }
  } else {
    console.log(`  MCP 状态    : 未启动（待机，配置监听端口 ${st.config.mcp.host}:${st.config.mcp.port}）`);
    console.log('  启动方式    : 在上面的 Web 管理后台点击「启动 MCP 服务」，或运行 localmcp mcp start');
  }
  console.log('-'.repeat(72));
  console.log('  保持本终端运行；按 Ctrl+C 优雅关闭 MCP 服务与管理后台。');
  console.log('');
}

function openInBrowser(url) {
  try {
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = process.env.ComSpec || 'cmd.exe';
      args = ['/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = [url];
    } else {
      cmd = 'xdg-open';
      args = [url];
    }
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

async function cmdStatus(opts, stateDir) {
  const runtime = requireRuntime(stateDir);
  const res = await adminApi(runtime, 'GET', '/api/status');
  const d = res.data;
  if (opts.json) {
    console.log(JSON.stringify({ ...d, runtime: { pid: runtime.pid, port: runtime.port, startedAt: runtime.startedAt } }, null, 2));
    return;
  }
  const t = d.tunnel || {};
  const mcp = d.mcp || null;
  const modeText = MODE_LABEL[d.mode] || d.mode;
  console.log(`LocalMCP v${d.version}  (pid ${runtime.pid}, panel port ${runtime.port})`);
  if (mcp) {
    console.log(`MCP 服务    : ${mcp.running ? `运行中 (${mcp.endpointUrl})` : `未启动 (${mcp.state})`}`);
  }
  console.log(`工作区      : ${d.workspaceRoot}`);
  console.log(`默认工作区  : ${d.defaultWorkspaceRoot || d.workspaceRoot}`);
  console.log(`权限模式    : ${modeText}`);
  console.log(`路径沙箱    : ${d.sandboxEnabled === false ? '已关闭（可访问任意本机路径）' : '开启（仅工作区）'}`);
  console.log(`敏感路径过滤: ${d.sensitiveFilter === false ? '已关闭（含状态目录暴露，慎用）' : '开启'}`);
  console.log(`可用工具    : ${(d.tools || []).join(', ')}`);
  console.log(`发布/隧道   : ${t.enabled === false ? '未启用' : `${t.provider || '—'} / ${t.state}`}`);
  if (t.enabled !== false) {
    console.log(`公网 MCP URL: ${t.publicMcpUrl || '（尚未配置或等待连接）'}`);
    if (t.lastError) console.log(`最近提示    : ${t.lastError}`);
  } else {
    console.log('公网 MCP URL: —（未启用公网发布）');
  }
  if (d.localMcpUrl) console.log(`本地 MCP    : ${d.localMcpUrl}`);
  console.log(`本地管理面板: http://127.0.0.1:${runtime.port}/panel#token=${runtime.adminToken}`);
}

async function cmdMcp(opts, stateDir) {
  const action = String(opts.positionals[0] || '').trim().toLowerCase();
  if (!['start', 'stop', 'restart'].includes(action)) {
    throw new Error('用法: localmcp mcp <start|stop|restart>');
  }
  const runtime = requireRuntime(stateDir);
  const res = await adminApi(runtime, 'POST', `/api/mcp/${action}`, {});
  const mcp = res.data && res.data.mcp;
  if (action === 'stop') {
    console.log('MCP 服务已停止（本地管理面板保持运行）。');
  } else {
    console.log(`MCP 服务已${action === 'restart' ? '重启' : '启动'}：${mcp && mcp.endpointUrl ? mcp.endpointUrl : 'ok'}`);
  }
}

async function cmdUse(opts, stateDir) {
  const dirArg = opts.positionals[0] || opts.workspace || process.cwd();
  const target = String(dirArg).startsWith('~') ? String(dirArg) : path.resolve(String(dirArg));
  const runtime = requireRuntime(stateDir);
  const res = await adminApi(runtime, 'POST', '/api/workspace', { workspace: target });
  const d = res.data;
  console.log(`已切换工作区: ${d.workspaceRoot}`);
  console.log(`权限模式保持: ${d.mode}；可用工具: ${(d.tools || []).join(', ')}`);
}

async function cmdMode(opts, stateDir) {
  const target = String((opts.positionals[0] || opts.mode || '')).trim().toLowerCase();
  if (!MODES.includes(target)) {
    throw new Error('用法: localmcp mode <readonly|write|full>');
  }
  const runtime = requireRuntime(stateDir);
  const res = await adminApi(runtime, 'POST', '/api/mode', {
    mode: target,
    ...(opts.ttlMinutes ? { ttlMinutes: opts.ttlMinutes } : {}),
  });
  const d = res.data;
  console.log(`权限模式已切换为 ${d.mode}；可用工具: ${(d.tools || []).join(', ')}`);
  if (d.elevationExpiresAt) {
    console.log(`⏱️  临时放权将于 ${new Date(d.elevationExpiresAt).toLocaleTimeString('zh-CN', { hour12: false })} 自动恢复为只读模式。`);
  }
  if (d.mode === 'full') {
    console.log('⚠️  完整模式：网页 AI 现在可以以你的用户身份执行任意本机命令，请确认你信任当前连接方。');
  }
}

async function cmdPauseResumeKill(action, stateDir) {
  const runtime = requireRuntime(stateDir);
  if (action === 'pause') {
    await adminApi(runtime, 'POST', '/api/mcp/pause', {});
    console.log('MCP 服务已暂停响应（托管隧道保持在线，公网地址不变）。运行 localmcp resume 恢复。');
  } else if (action === 'resume') {
    await adminApi(runtime, 'POST', '/api/mcp/resume', {});
    console.log('MCP 服务已恢复响应。');
  } else {
    const res = await adminApi(runtime, 'POST', '/api/mcp/kill-switch', {});
    const d = res.data || {};
    console.log(`🚨 已触发紧急熔断：暂停 MCP、中止 ${d.aborted || 0} 个在途任务、拒绝 ${d.denied || 0} 个待审批请求并已恢复为只读安全模式。`);
  }
}

async function cmdDaemon(opts, stateDir, rawArgv) {
  const action = String(opts.positionals[0] || '').trim().toLowerCase();
  if (!['start', 'stop', 'status', 'logs'].includes(action)) {
    throw new Error('用法: localmcp daemon <start|stop|status|logs>');
  }
  const logFile = path.join(stateDir, 'daemon.log');

  if (action === 'logs') {
    if (!fs.existsSync(logFile)) {
      console.log(`尚无后台日志文件：${logFile}`);
      return;
    }
    const lines = fs.readFileSync(logFile, 'utf8').split(/\r?\n/);
    console.log(lines.slice(-80).join('\n'));
    return;
  }

  if (action === 'status') {
    const rt = readRuntimeState(stateDir);
    if (!rt) {
      console.log('LocalMCP 后台服务未运行。');
      return;
    }
    try {
      const res = await adminApi(rt, 'GET', '/api/status');
      const d = res.data;
      console.log(`LocalMCP 后台运行中 (pid=${rt.pid}, panel=${rt.port}, mcp=${d.mcp && d.mcp.running ? (d.mcp.paused ? '已暂停' : '运行中') : '未启动'})`);
      if (d.tunnel && d.tunnel.publicMcpUrl) console.log(`公网 MCP URL: ${d.tunnel.publicMcpUrl}`);
      console.log(`管理后台    : http://127.0.0.1:${rt.port}/panel#token=${rt.adminToken}`);
      console.log(`后台日志    : ${logFile}`);
    } catch (err) {
      console.log(`检测到残留 runtime.json (pid=${rt.pid}) 但无法连接：${err.message}`);
    }
    return;
  }

  if (action === 'stop') {
    const rt = readRuntimeState(stateDir);
    if (!rt) {
      console.log('LocalMCP 后台服务当前未运行。');
      return;
    }
    try {
      await adminApi(rt, 'POST', '/api/host/shutdown', {});
      console.log(`已向 LocalMCP (pid=${rt.pid}) 发送优雅关闭指令。`);
    } catch (_) {
      if (rt.watchdogPid) {
        await requestWatchdogStop(stateDir, rt);
        console.log('已向独立守护进程请求停止服务。');
        return;
      }
      try {
        process.kill(rt.pid, 'SIGTERM');
        console.log(`已终止进程 pid=${rt.pid}。`);
      } catch (killErr) {
        throw new Error(`停止后台服务失败: ${killErr.message}`);
      }
    }
    return;
  }

  // action === 'start'
  const existing = readRuntimeState(stateDir);
  if (existing) {
    try {
      await adminApi(existing, 'GET', '/api/status');
      console.log(`LocalMCP 已经在后台运行 (pid=${existing.pid})：http://127.0.0.1:${existing.port}/panel#token=${existing.adminToken}`);
      return;
    } catch (_) { /* stale runtime.json, continue */ }
  }

  fs.mkdirSync(stateDir, { recursive: true });
  const outFd = fs.openSync(logFile, 'a');
  const cliFile = fileURLToPath(import.meta.url);
  // Strip `daemon` and `start` and `--panel-only` from rawArgv and forward remaining flags
  const forwardArgs = [];
  let skippedDaemon = false;
  let skippedSub = false;
  for (const a of rawArgv) {
    if (!skippedDaemon && a === 'daemon') { skippedDaemon = true; continue; }
    if (skippedDaemon && !skippedSub && a === 'start') { skippedSub = true; continue; }
    if (a === '--panel-only') continue;
    forwardArgs.push(a);
  }
  const childArgs = [cliFile, opts.panelOnly ? 'panel' : 'start', ...forwardArgs];
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, outFd],
  });
  child.unref();
  try { fs.closeSync(outFd); } catch (_) { /* ignore */ }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let rt = null;
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    const cand = readRuntimeState(stateDir);
    if (cand && (cand.pid === child.pid || (opts.watchdog && cand.watchdogPid === child.pid))) {
      rt = cand;
      break;
    }
  }
  if (!rt) {
    console.log(`已拉起后台进程 (pid=${child.pid})，但尚未检测到就绪状态，请查看日志：${logFile}`);
    return;
  }
  console.log(`LocalMCP 已在后台启动 (pid=${rt.pid})`);
  console.log(`管理后台: http://127.0.0.1:${rt.port}/panel#token=${rt.adminToken}`);
  console.log(`后台日志: ${logFile}`);
}

async function cmdReconnect(opts, stateDir) {
  const runtime = requireRuntime(stateDir);
  const res = await adminApi(runtime, 'POST', '/api/tunnel/reconnect', {});
  console.log(`已请求立即重连隧道（当前状态: ${res.data && res.data.tunnel ? res.data.tunnel.state : 'unknown'}）。`);
}

function parseProtectionToggle(value) {
  const v = String(value || '').trim().toLowerCase();
  if (['on', 'true', '1', 'enable', 'enabled'].includes(v)) return true;
  if (['off', 'false', '0', 'disable', 'disabled'].includes(v)) return false;
  return null;
}

async function cmdProtection(opts, stateDir, feature) {
  const target = String(opts.positionals[0] || '').trim();
  const enabled = parseProtectionToggle(target);
  if (enabled === null) throw new Error(`用法: localmcp ${feature} <on|off>`);
  const runtime = requireRuntime(stateDir);
  const body = {
    ...(feature === 'sandbox' ? { sandbox: enabled } : { sensitiveFilter: enabled }),
    ...(opts.ttlMinutes ? { ttlMinutes: opts.ttlMinutes } : {}),
  };
  const res = await adminApi(runtime, 'POST', '/api/protection', body);
  const d = res.data;
  if (feature === 'sandbox') {
    console.log(`路径沙箱已${d.sandboxEnabled ? '开启' : '关闭（仅本次运行有效，重启管理后台后自动恢复）'}。${d.sandboxEnabled ? '' : ' 文件工具现在可以访问任意本机路径（仍受敏感过滤约束，除非也已关闭）。'}`);
  } else {
    console.log(`敏感路径过滤已${d.sensitiveFilter ? '开启' : '关闭（仅本次运行有效，重启管理后台后自动恢复）'}。${d.sensitiveFilter ? '' : ' 警告：网页 AI 现在可以读取 .env、私钥以及 LocalMCP 状态目录中的 Owner Token/OAuth 数据/管理令牌。'}`);
  }
}

async function cmdDoctor(opts, stateDir) {
  if (opts.positionals[0] && !opts.workspace) opts.workspace = opts.positionals[0];
  const workspaceDir = path.resolve(opts.workspace || process.cwd());
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  const major = Number(process.versions.node.split('.')[0]);
  add('node', major >= 20 ? 'PASS' : 'FAIL', `Node ${process.versions.node}（要求 >= 20）`);

  let wsOk = false;
  try { wsOk = fs.statSync(workspaceDir).isDirectory(); } catch (_) { wsOk = false; }
  add('workspace', wsOk ? 'PASS' : 'FAIL', `${workspaceDir}${wsOk ? '' : ' 不存在或不是目录'}`);

  let stateOk = false;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.accessSync(stateDir, fs.constants.W_OK);
    stateOk = true;
  } catch (_) { stateOk = false; }
  add('stateDir', stateOk ? 'PASS' : 'FAIL', `${stateDir}${stateOk ? ' 可写' : ' 不可写'}`);

  if (stateOk) {
    try {
      const cfg = loadConfig(stateDir, { workspaceDir, configPath: opts.configPath });
      add('config', cfg.exists ? 'PASS' : 'WARN', cfg.exists ? `${cfg.path}（已配置）` : `${cfg.path}（尚未创建，首次启动管理面板将自动生成）`);
    } catch (err) {
      add('config', 'FAIL', err.message);
    }
  }

  const running = stateOk ? readRuntimeState(stateDir) : null;
  if (running) {
    let detail = `runtime.json 存在但无法连接（可能已退出，pid=${running.pid}）`;
    let ok = false;
    try {
      const res = await adminApi(running, 'GET', '/api/status');
      const d = res.data;
      ok = true;
      const mcpDesc = d.mcp ? `mcp=${d.mcp.running ? `running:${d.mcp.port}` : d.mcp.state}` : `port=${running.port}`;
      detail = `运行中 pid=${running.pid} panelPort=${running.port} ${mcpDesc} workspace=${d.workspaceRoot} mode=${d.mode}`;
    } catch (_) { ok = false; }
    add('running', ok ? 'PASS' : 'WARN', detail);
  } else {
    add('running', 'WARN', '未检测到运行中的实例（仅检查静态环境）');
  }

  const [cf, ssh, ts] = await Promise.all([findInstalledCloudflared(stateDir), findCommand('ssh'), detectTailscaleStatus()]);
  add('cloudflared', cf ? 'PASS' : 'WARN', cf || '未找到（若使用外部自建 FRP 可忽略）');

  add('ssh', ssh ? 'PASS' : 'WARN', ssh || '未找到 ssh（若使用外部自建 FRP 可忽略）');

  add('tailscale', ts.loggedIn ? 'PASS' : 'INFO', ts.installed
    ? (ts.loggedIn ? `${ts.publicBaseUrl}（请确认已启用 Tailscale Funnel）` : `${ts.binPath}（未登录或未启动）`)
    : '未安装（可选，用于 Tailscale Funnel）');

  if (opts.json) {
    console.log(JSON.stringify({ checks, workspaceDir, stateDir }, null, 2));
  } else {
    console.log('LocalMCP doctor');
    for (const c of checks) console.log(`  [${c.status}] ${c.name}: ${c.detail}`);
  }
  const failed = checks.some((c) => c.status === 'FAIL');
  if (failed) process.exitCode = 1;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误: ${err.message}\n`);
    console.error(HELP);
    process.exit(2);
  }

  if (opts.help || opts.command === 'help') {
    console.log(HELP);
    return;
  }
  if (opts.version || opts.command === 'version') {
    console.log(VERSION);
    return;
  }

  const stateDir = path.resolve(opts.stateDir || defaultStateDir());

  try {
    switch (opts.command) {
      case 'status':
        if (opts.positionals.length) throw new Error('用法: localmcp status [--json]');
        await cmdStatus(opts, stateDir);
        return;
      case 'mcp':
        if (opts.positionals.length !== 1) throw new Error('用法: localmcp mcp <start|stop|restart>');
        await cmdMcp(opts, stateDir);
        return;
      case 'daemon':
        if (opts.positionals.length !== 1) throw new Error('用法: localmcp daemon <start|stop|status|logs>');
        await cmdDaemon(opts, stateDir, process.argv.slice(2));
        return;
      case 'pause':
      case 'resume':
      case 'kill':
        await cmdPauseResumeKill(opts.command, stateDir);
        return;
      case 'use':
        if (opts.positionals.length > 1) throw new Error('用法: localmcp use [目录]');
        await cmdUse(opts, stateDir);
        return;
      case 'mode':
        if (opts.positionals.length > 1) throw new Error('用法: localmcp mode <readonly|write|full>');
        await cmdMode(opts, stateDir);
        return;
      case 'sandbox':
        if (opts.positionals.length !== 1) throw new Error('用法: localmcp sandbox <on|off>');
        await cmdProtection(opts, stateDir, 'sandbox');
        return;
      case 'sensitive':
        if (opts.positionals.length !== 1) throw new Error('用法: localmcp sensitive <on|off>');
        await cmdProtection(opts, stateDir, 'sensitive');
        return;
      case 'reconnect':
        if (opts.positionals.length) throw new Error('用法: localmcp reconnect');
        await cmdReconnect(opts, stateDir);
        return;
      case 'import':
        if (opts.positionals.length !== 1) throw new Error('用法: localmcp import <mcp.json> [--config <文件>] [--overwrite] [--dry-run] [--json]');
        await cmdImport(opts, stateDir);
        return;
      case 'autostart':
        if (opts.positionals.length > 1) throw new Error('用法: localmcp autostart <on|off|status> [--panel-only] [--json]');
        await cmdAutostart(opts, stateDir);
        return;
      case 'doctor':
        await cmdDoctor(opts, stateDir);
        return;
      case 'panel':
      case 'start':
        break;
      default:
        throw new Error(`未知命令: ${opts.command}`);
    }
  } catch (err) {
    console.error(`失败: ${err && err.message ? err.message : err}`);
    process.exit(1);
  }

  if (opts.positionals.length) {
    console.error(`${opts.command} 不接受位置参数: ${opts.positionals.join(' ')}`);
    process.exit(2);
  }

  const watchChild = opts.watchdog && process.send && process.env.LOCALMCP_WATCH_CHILD;
  if (opts.watchdog && !watchChild) {
    const cli = fileURLToPath(import.meta.url);
    process.exitCode = await supervise({ stateDir, launch: recovery => launchHost(cli, process.argv.slice(2), recovery) });
    return;
  }
  delete process.env.LOCALMCP_WATCH_CHILD;
  const recoveryId = watchChild && watchChild !== 'initial' ? watchChild : null;
  const autoStartMcp = !recoveryId && opts.explicitStart === true;
  let host;
  let stopRequested = false;
  let requestStop = () => { stopRequested = true; };
  const onWatchState = watchChild ? watchChannel(() => requestStop()) : null;
  if (recoveryId) {
    // Never replay one-off privilege increases or overwrite saved settings.
    if (opts.mode !== 'readonly') opts.mode = undefined;
    opts.allowSensitive = opts.sandbox = opts.noAuth = undefined;
  }
  const configOverrides = buildOverridesFromOpts(opts);

  console.log(autoStartMcp
    ? '正在启动 LocalMCP 管理后台与 MCP 服务 ...'
    : '正在启动 LocalMCP 本地 Web 管理后台（MCP 待机，可在页面内启动） ...');

  try {
    host = await startLocalMcpHost({
      stateDir,
      configPath: opts.configPath,
      workspaceDir: opts.workspace ? path.resolve(opts.workspace) : process.cwd(),
      configOverrides,
      saveOverrides: !recoveryId && opts.save === true,
      onWatchState,
      recoveryId,
      autoStartMcp,
      log: (...a) => console.log(...a),
    });
  } catch (err) {
    console.error(`启动失败: ${err && err.message ? err.message : err}`);
    process.exit(1);
  }

  printHostBanner(host, !!host.mcpServer);

  const shouldOpen = opts.open || (host.config && host.config.panel && host.config.panel.autoOpenBrowser === true);
  if (!recoveryId && shouldOpen && host.dashboardUrl) {
    if (openInBrowser(host.dashboardUrl)) console.log('已在默认浏览器中打开本地管理后台。');
    else console.log('无法自动打开浏览器，请手动复制上面的管理后台链接。');
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    onWatchState?.({ shutdown: true });
    console.log(`\n收到 ${signal}，正在关闭 MCP 服务与管理后台 ...`);
    try { await host.close(); } catch (_) { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', () => { shutdown('SIGINT'); });
  process.on('SIGTERM', () => { shutdown('SIGTERM'); });
  process.on('SIGHUP', () => { shutdown('SIGHUP'); });
  requestStop = () => shutdown('watchdog');
  if (stopRequested) requestStop();
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});

async function cmdImport(opts, stateDir) {
  const targetFile = path.resolve(opts.positionals[0]);
  if (!fs.existsSync(targetFile)) {
    throw new Error(`找不到 JSON 文件: ${targetFile}`);
  }
  const rawText = fs.readFileSync(targetFile, 'utf8');
  const { config: currentCfg, path: configPath } = loadConfig(stateDir, {
    workspaceDir: process.cwd(),
    configPath: opts.configPath,
  });
  const existingSlots = Array.isArray(currentCfg.slots) ? currentCfg.slots : [];
  const parsed = parseMcpServersJson(rawText, {
    existingSlotIds: existingSlots.map((s) => s.id),
  });
  if (!parsed.ok) {
    throw new Error(parsed.errors.join('；') || '未能解析出任何可导入的 MCP 服务');
  }

  const { nextSlots, added, updated, skipped } = mergeSlotImport(existingSlots, parsed.slots, opts.overwrite);
  const validated = normalizeConfig({ ...currentCfg, slots: nextSlots }, {
    workspaceDir: currentCfg.workspace.root || process.cwd(),
    strict: true,
  });

  const warnings = [...parsed.errors];
  let hotReloaded = false;
  if (!opts.dryRun && (added.length > 0 || updated.length > 0)) {
    saveConfig(stateDir, validated, { configPath, workspaceDir: validated.workspace.root });
    const rt = readRuntimeState(stateDir);
    // A state directory can be reused with different --config files.
    if (rt?.adminBaseUrl && rt.configPath === configPath) {
      try {
        await adminApi(rt, 'POST', '/api/slots/reload', { configPath });
        hotReloaded = true;
      } catch (_) {
        warnings.push('配置已保存，运行中的实例未确认更新。请在空闲时重启管理后台以加载新插槽。');
      }
    }
  }

  const summary = {
    file: targetFile,
    configPath,
    dryRun: opts.dryRun === true,
    added: added.map((s) => ({ id: s.id, type: s.kernel.type, route: `/r/${s.id}/mcp` })),
    updated: updated.map((s) => ({ id: s.id, type: s.kernel.type, route: `/r/${s.id}/mcp` })),
    skipped,
    warnings,
    hotReloaded,
    totalSlots: validated.slots.length,
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(opts.dryRun
    ? `[预览模式] 解析自 ${targetFile}（未写入磁盘）：`
    : `已导入 mcpServers 到 ${configPath}${hotReloaded ? '（已热推送至运行中实例）' : ''}：`);
  for (const s of summary.added) console.log(`  + [新增] ${s.route}  (${s.type})`);
  for (const s of summary.updated) console.log(`  ~ [覆盖] ${s.route}  (${s.type})`);
  for (const id of summary.skipped) console.log(`  - [跳过] /r/${id}/mcp（已存在，传 --overwrite 可覆盖）`);
  for (const w of summary.warnings) console.log(`  ! [提示] ${w}`);
  console.log(`当前共 ${summary.totalSlots} 个并行插槽。`);
}

async function cmdAutostart(opts, stateDir) {
  const action = (opts.positionals[0] || 'status').toLowerCase();
  const cliPath = fileURLToPath(import.meta.url);
  const common = {
    cliPath,
    stateDir: opts.stateDir ? stateDir : '',
    panelOnly: opts.panelOnly,
  };
  let result;
  if (action === 'on' || action === 'enable') {
    result = enableAutostart(common);
  } else if (action === 'off' || action === 'disable') {
    result = disableAutostart(common);
  } else if (action === 'status') {
    result = getAutostartStatus(common);
  } else {
    throw new Error('用法: localmcp autostart <on|off|status> [--panel-only] [--json]');
  }
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (action === 'on' || action === 'enable') {
    console.log(`已开启开机自启 (${result.backend})：${result.target}`);
  } else if (action === 'off' || action === 'disable') {
    console.log(`已关闭开机自启 (${result.backend})：${result.target}`);
  } else {
    console.log(`开机自启状态: ${result.enabled ? '已开启' : '未开启'} (${result.backend})`);
    console.log(`位置: ${result.target}`);
  }
}
