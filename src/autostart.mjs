// Zero-dependency cross-platform user-level autostart helper for LocalMCP.
//   - Windows: HKCU\Software\Microsoft\Windows\CurrentVersion\Run (LocalMCP)
//   - macOS:   ~/Library/LaunchAgents/io.localmcp.daemon.plist
//   - Linux:   ~/.config/systemd/user/localmcp.service

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const WIN_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const WIN_VALUE_NAME = 'LocalMCP';
const MAC_LABEL = 'io.localmcp.daemon';

function quoteWinArg(value) {
  const s = String(value);
  return `"${s.replace(/"/g, '\\"')}"`;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildAutostartCommand({
  nodePath = process.execPath,
  cliPath,
  stateDir = '',
  panelOnly = false,
} = {}) {
  const args = [cliPath, 'daemon', 'start'];
  if (stateDir) args.push('--state-dir', path.resolve(stateDir));
  if (panelOnly) args.push('--panel-only');
  return { nodePath, args };
}

export function buildAutostartArtifacts({
  platform = process.platform,
  homeDir = os.homedir(),
  nodePath = process.execPath,
  cliPath,
  stateDir = '',
  panelOnly = false,
} = {}) {
  const cmd = buildAutostartCommand({ nodePath, cliPath, stateDir, panelOnly });
  if (platform === 'win32') {
    const commandLine = [quoteWinArg(cmd.nodePath), ...cmd.args.map(quoteWinArg)].join(' ');
    return {
      platform,
      backend: 'windows-registry',
      target: `${WIN_RUN_KEY}\\${WIN_VALUE_NAME}`,
      commandLine,
    };
  }
  if (platform === 'darwin') {
    const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`);
    const allArgs = [cmd.nodePath, ...cmd.args];
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${MAC_LABEL}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      ...allArgs.map((a) => `    <string>${escapeXml(a)}</string>`),
      '  </array>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    return { platform, backend: 'macos-launchagent', target: plistPath, content };
  }
  const unitPath = path.join(homeDir, '.config', 'systemd', 'user', 'localmcp.service');
  const execStart = [cmd.nodePath, ...cmd.args].map((a) => (/\s/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
  const content = [
    '[Unit]',
    'Description=LocalMCP Public Gateway & Governance Hub',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    `ExecStart=${execStart}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  return { platform, backend: 'linux-systemd-user', target: unitPath, content };
}

export function getAutostartStatus(options = {}) {
  const platform = options.platform || process.platform;
  const spec = buildAutostartArtifacts(options);
  if (platform === 'win32') {
    const res = spawnSync('reg.exe', ['query', WIN_RUN_KEY, '/v', WIN_VALUE_NAME], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const enabled = res.status === 0;
    let command = '';
    if (enabled && res.stdout) {
      const m = res.stdout.match(/REG_\w+\s+(.+)/);
      if (m) command = m[1].trim();
    }
    return { enabled, backend: spec.backend, target: spec.target, command };
  }
  const enabled = fs.existsSync(spec.target);
  return {
    enabled,
    backend: spec.backend,
    target: spec.target,
    command: enabled ? fs.readFileSync(spec.target, 'utf8').trim() : '',
  };
}

export function enableAutostart(options = {}) {
  const platform = options.platform || process.platform;
  const spec = buildAutostartArtifacts(options);
  if (platform === 'win32') {
    const res = spawnSync(
      'reg.exe',
      ['add', WIN_RUN_KEY, '/v', WIN_VALUE_NAME, '/t', 'REG_SZ', '/d', spec.commandLine, '/f'],
      { encoding: 'utf8', windowsHide: true },
    );
    if (res.status !== 0) {
      throw new Error(`写入 Windows 开机自启注册表失败: ${(res.stderr || res.stdout || '').trim()}`);
    }
    return { enabled: true, backend: spec.backend, target: spec.target, command: spec.commandLine };
  }
  fs.mkdirSync(path.dirname(spec.target), { recursive: true });
  fs.writeFileSync(spec.target, spec.content, 'utf8');
  if (platform === 'linux') {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    spawnSync('systemctl', ['--user', 'enable', 'localmcp.service'], { stdio: 'ignore' });
  }
  return { enabled: true, backend: spec.backend, target: spec.target, command: spec.content };
}

export function disableAutostart(options = {}) {
  const platform = options.platform || process.platform;
  const spec = buildAutostartArtifacts(options);
  if (platform === 'win32') {
    const res = spawnSync('reg.exe', ['delete', WIN_RUN_KEY, '/v', WIN_VALUE_NAME, '/f'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    // Exit code 1 with "unable to find" means already removed
    if (res.status !== 0 && !/unable to find|找不到/i.test(`${res.stdout || ''}${res.stderr || ''}`)) {
      throw new Error(`删除 Windows 开机自启项失败: ${(res.stderr || res.stdout || '').trim()}`);
    }
    return { enabled: false, backend: spec.backend, target: spec.target };
  }
  if (platform === 'linux') {
    spawnSync('systemctl', ['--user', 'disable', 'localmcp.service'], { stdio: 'ignore' });
  }
  try { fs.rmSync(spec.target, { force: true }); } catch (_) { /* ignore */ }
  if (platform === 'linux') {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
  }
  return { enabled: false, backend: spec.backend, target: spec.target };
}
