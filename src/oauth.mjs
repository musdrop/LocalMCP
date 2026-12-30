// LocalMCP - Zero-dependency Standard MCP OAuth 2.0 Server.
// Adapted from gemini-bridge remote-mcp/oauth.mjs (MIT, Copyright (c) 2026 startGalway).
// Implements RFC 9728 (Protected Resource Metadata), RFC 8414 (Authorization Server Metadata),
// RFC 7591 (Dynamic Client Registration), and OAuth 2.0 Authorization Code + PKCE (S256/plain)
// + Refresh Token flow with atomic persistence in <stateDir>/oauth.json.
//
// Hardening added for LocalMCP:
//   - no wildcard CORS headers (callers pass an empty corsHeaders object)
//   - a consent form requires the Owner Token when auth is enabled, even on loopback
//   - the authenticated local admin can approve a pending request separately
//   - cross-origin browser POSTs to OAuth endpoints are rejected

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BODY_BYTES = 1024 * 1024; // 1MB for OAuth endpoints
const ACCESS_TOKEN_TTL_SEC = 86400; // 24 hours
const REFRESH_TOKEN_TTL_MS = 30 * 86400 * 1000; // 30 days
const AUTH_CODE_TTL_MS = 120 * 1000; // 120 seconds
const NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_CLIENTS = 500;
const MAX_TOKENS = 1000;
const MAX_PENDING_NONCES = 500;
const MAX_AUTH_CODES = 500;
const MAX_NONCE_FAILED_ATTEMPTS = 5;

const DEFAULT_CORS_HEADERS = {};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function firstHeaderValue(val) {
  if (Array.isArray(val)) val = val[0];
  if (typeof val !== 'string') return '';
  return val.split(',')[0].trim();
}

function extractHostHostname(hostHeader) {
  const raw = firstHeaderValue(hostHeader).replace(/[\r\n\s]/g, '').toLowerCase();
  if (!raw) return '127.0.0.1';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    return closeIdx >= 0 ? raw.slice(0, closeIdx + 1) : raw;
  }
  const colonIdx = raw.indexOf(':');
  return colonIdx >= 0 ? raw.slice(0, colonIdx) : raw;
}

/**
 * Returns true when the request arrived via a reverse proxy / Cloudflare tunnel
 * or targets a non-loopback Host header, or when GB_OAUTH_REQUIRE_TOKEN=1 is set.
 */
export function isProxiedOrRemoteRequest(req) {
  if (process.env.GB_OAUTH_REQUIRE_TOKEN === '1') return true;
  const headers = (req && req.headers) || {};
  if (
    firstHeaderValue(headers['x-forwarded-for']) ||
    firstHeaderValue(headers['x-forwarded-host']) ||
    firstHeaderValue(headers['cf-connecting-ip']) ||
    firstHeaderValue(headers.forwarded)
  ) {
    return true;
  }
  const xfProto = firstHeaderValue(headers['x-forwarded-proto']).toLowerCase();
  if (xfProto && xfProto !== 'http') {
    return true;
  }
  const hostname = extractHostHostname(headers.host);
  return hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]';
}

/**
 * Dynamically computes the public request origin (<proto>://<host>) from
 * X-Forwarded-Proto / X-Forwarded-Host / Host headers so OAuth discovery works
 * seamlessly on 127.0.0.1 and behind cloudflared / reverse-proxy HTTPS tunnels.
 */
export function getRequestOrigin(req, fallbackHost = '127.0.0.1', fallbackPort = 8766, options = {}) {
  const configuredPublic = typeof options.publicBaseUrl === 'string' ? options.publicBaseUrl.trim().replace(/\/+$/, '') : '';
  if (configuredPublic) {
    if (options.forcePublicOrigin === true || isProxiedOrRemoteRequest(req)) {
      return configuredPublic;
    }
  }
  const headers = (req && req.headers) || {};
  const rawProto = firstHeaderValue(headers['x-forwarded-proto']).toLowerCase();
  const rawHost = (
    firstHeaderValue(headers['x-forwarded-host']) ||
    firstHeaderValue(headers.host) ||
    ''
  ).replace(/[\r\n\s]/g, '');

  const effectiveHost = rawHost || `${fallbackHost}:${fallbackPort}`;
  const hostname = extractHostHostname(effectiveHost);
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
  // Public tunnel hostnames default to https even when the proxy does not send X-Forwarded-Proto.
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : (isLoopback ? 'http' : 'https');
  return `${proto}://${effectiveHost}`;
}

function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
  });
}

function parseFormOrJsonBody(req, rawBody) {
  const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  const trimmed = rawBody.trim();
  if (!trimmed) return {};

  if (contentType.includes('application/json') || (!contentType.includes('application/x-www-form-urlencoded') && trimmed.startsWith('{'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  const params = new URLSearchParams(rawBody);
  const out = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function parseBasicAuth(req) {
  const auth = req && req.headers && req.headers.authorization;
  if (typeof auth !== 'string') return null;
  const m = auth.match(/^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return null;
  try {
    const decoded = Buffer.from(m[1], 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return {
      client_id: decodeURIComponent(decoded.slice(0, idx)),
      client_secret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch (_) {
    return null;
  }
}

function writeJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    ...extraHeaders,
  });
  res.end(payload);
}

function writeHtml(res, statusCode, html, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html, 'utf8'),
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(html);
}

function writeEmpty(res, statusCode, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end();
}

function renderOwnerTokenErrorPage({ origin, clientName, clientId, reasonCode, message, retryUrl }) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Owner Token 验证失败 - LocalMCP</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --card: #121826;
      --border: #243046;
      --text: #e6edf7;
      --muted: #8fa1bc;
      --danger: #ef4444;
      --danger-bg: rgba(239, 68, 68, 0.14);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: radial-gradient(circle at top, #28141e 0%, var(--bg) 60%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: var(--card);
      border: 1px solid rgba(239, 68, 68, 0.45);
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--danger-bg);
      color: #fca5a5;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 12px;
    }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0 0 14px; color: var(--muted); font-size: 14px; line-height: 1.5; }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: #fca5a5;
    }
    .btn {
      display: inline-block;
      margin: 6px 0 16px;
      padding: 10px 18px;
      border-radius: 10px;
      background: #22c55e;
      color: #052e16;
      font-weight: 600;
      font-size: 14px;
      text-decoration: none;
    }
    .btn:hover { background: #16a34a; color: #fff; }
    .tip { font-size: 13px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${escapeHtml(reasonCode || 'OWNER_TOKEN_REQUIRED')}</div>
    <h1>Owner Token 验证失败</h1>
    <p>${escapeHtml(message)}</p>
    <p>Client: <strong>${escapeHtml(clientName || clientId)}</strong> &middot; Server: <code>${escapeHtml(origin)}</code></p>
    ${retryUrl ? `<a class="btn" href="${escapeHtml(retryUrl)}">重新填写 Owner Token</a>` : ''}
    <p class="tip">请从终端、状态目录的 <code>owner-token.txt</code>，或管理面板 Owner Token 旁的“复制”按钮获取完整令牌；面板里默认脱敏显示的令牌不能直接用。</p>
  </main>
</body>
</html>`;
}

function renderAuthorizeErrorPage({ origin, badge, title, message, retryUrl }) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} - LocalMCP</title>
  <style>
    :root { color-scheme: dark; --bg: #0b0f17; --card: #121826; --text: #e6edf7; --muted: #8fa1bc; --danger: #ef4444; --danger-bg: rgba(239, 68, 68, .14); }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px; background: radial-gradient(circle at top, #28141e 0%, var(--bg) 60%); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif; }
    .card { width: 100%; max-width: 480px; background: var(--card); border: 1px solid rgba(239, 68, 68, .45); border-radius: 16px; padding: 28px; box-shadow: 0 24px 64px rgba(0, 0, 0, .45); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; background: var(--danger-bg); color: #fca5a5; font-size: 12px; font-weight: 600; margin-bottom: 12px; }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0 0 14px; color: var(--muted); font-size: 14px; line-height: 1.6; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #fca5a5; word-break: break-all; }
    .btn { display: inline-block; margin: 6px 0 16px; padding: 10px 18px; border-radius: 10px; background: #22c55e; color: #052e16; font-weight: 600; font-size: 14px; text-decoration: none; }
    .btn:hover { background: #16a34a; color: #fff; }
    .tip { font-size: 13px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">${escapeHtml(badge)}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    <p>Server: <code>${escapeHtml(origin)}</code></p>
    ${retryUrl ? `<a class="btn" href="${escapeHtml(retryUrl)}">重新授权</a>` : ''}
    <p class="tip">如果仍无法完成，请回到 Gemini / ChatGPT / Claude 等网页端，移除后重新添加这个 MCP 连接器，再从连接器发起授权。</p>
  </main>
</body>
</html>`;
}

function renderApprovalPage({
  origin,
  clientName,
  clientId,
  redirectUri,
  scope,
  state,
  codeChallenge,
  codeChallengeMethod,
  nonce,
  authEnabled = true,
  ownerTokenRequired = false,
  lang = 'en',
}) {
  const isZh = lang === 'zh';
  const pkceLabel = codeChallenge
    ? `PKCE (${codeChallengeMethod || 'plain'})`
    : (isZh ? '无 PKCE' : 'No PKCE');

  return `<!DOCTYPE html>
<html lang="${isZh ? 'zh-CN' : 'en'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${isZh ? '授权访问 - LocalMCP' : 'Authorize Access - LocalMCP'}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --card: #121826;
      --border: #243046;
      --text: #e6edf7;
      --muted: #8fa1bc;
      --accent: #38bdf8;
      --ok: #22c55e;
      --ok-hover: #16a34a;
      --danger: #ef4444;
      --danger-bg: rgba(239, 68, 68, 0.14);
      --pill-bg: rgba(56, 189, 248, 0.14);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background: radial-gradient(circle at top, #152036 0%, var(--bg) 60%);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--pill-bg);
      color: var(--accent);
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.02em;
      margin-bottom: 12px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      line-height: 1.3;
    }
    p.sub {
      margin: 0 0 20px;
      color: var(--muted);
      font-size: 14px;
      line-height: 1.5;
    }
    .meta {
      background: rgba(11, 15, 23, 0.7);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
      margin-bottom: 22px;
      font-size: 13px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 6px 0;
      border-bottom: 1px solid rgba(36, 48, 70, 0.6);
    }
    .row:last-child { border-bottom: none; }
    .label { color: var(--muted); flex-shrink: 0; }
    .val {
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      word-break: break-all;
      text-align: right;
    }
    .actions {
      display: flex;
      flex-direction: row-reverse;
      gap: 12px;
    }
    button {
      flex: 1;
      border: none;
      border-radius: 10px;
      padding: 12px 16px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, transform 0.05s ease;
    }
    button:active { transform: translateY(1px); }
    .btn-approve {
      background: var(--ok);
      color: #052e16;
    }
    .btn-approve:hover { background: var(--ok-hover); color: #ffffff; }
    .btn-deny {
      background: var(--danger-bg);
      color: #fca5a5;
      border: 1px solid rgba(239, 68, 68, 0.35);
    }
    .btn-deny:hover { background: rgba(239, 68, 68, 0.25); }
    .foot {
      margin-top: 16px;
      font-size: 12px;
      color: var(--muted);
      text-align: center;
    }
    .token-box {
      margin-bottom: 18px;
    }
    .token-box label {
      display: block;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 6px;
      color: var(--text);
    }
    .token-box input {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: rgba(11, 15, 23, 0.85);
      color: var(--text);
      font-size: 13px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .token-box .hint {
      margin-top: 6px;
      font-size: 12px;
      color: var(--muted);
      line-height: 1.4;
    }
    .panel-tip {
      margin-bottom: 16px;
      padding: 10px 12px;
      border-radius: 10px;
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.25);
      font-size: 12.5px;
      color: #bae6fd;
      line-height: 1.45;
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="badge">LocalMCP &middot; OAuth 2.0</div>
    <h1>${isZh ? '授权访问本地工作区' : 'Authorize Workspace Access'}</h1>
    <p class="sub">${isZh
      ? `<strong>${escapeHtml(clientName || clientId)}</strong> 正在请求调用你本机受沙箱保护的 MCP 工作区工具。`
      : `<strong>${escapeHtml(clientName || clientId)}</strong> is requesting permission to call sandboxed MCP workspace tools on this machine.`}</p>
    <div class="meta">
      <div class="row"><span class="label">${isZh ? '服务端' : 'Server'}</span><span class="val">${escapeHtml(origin)}</span></div>
      <div class="row"><span class="label">${isZh ? '客户端 ID' : 'Client ID'}</span><span class="val">${escapeHtml(clientId)}</span></div>
      <div class="row"><span class="label">${isZh ? '回调地址' : 'Redirect URI'}</span><span class="val">${escapeHtml(redirectUri)}</span></div>
      <div class="row"><span class="label">${isZh ? '权限范围' : 'Scope'}</span><span class="val">${escapeHtml(scope)}</span></div>
      <div class="row"><span class="label">${isZh ? '安全校验' : 'Security'}</span><span class="val">${escapeHtml(pkceLabel)}</span></div>
    </div>
    <div class="panel-tip" id="panelTip">${isZh
      ? '快捷方式：你也可以直接在本机 LocalMCP 管理后台顶部横幅点击「一键批准」，本页将自动跳转，无需复制粘贴令牌。'
      : 'Tip: You can also click "One-Click Approve" in your local LocalMCP Admin Panel — this page will redirect automatically without pasting the token.'}</div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="nonce" value="${escapeHtml(nonce)}">
      <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
      <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
      <input type="hidden" name="state" value="${escapeHtml(state)}">
      <input type="hidden" name="scope" value="${escapeHtml(scope)}">
      <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
      ${authEnabled ? `<div class="token-box">
        <label for="owner_token">${isZh ? 'Workspace Owner Token（必填）' : `Workspace Owner Token${ownerTokenRequired ? ' (Required)' : ''}`}</label>
        <input type="password" id="owner_token" name="owner_token" autocomplete="off" placeholder="${isZh ? '粘贴终端或管理后台复制的完整 Owner Token' : (ownerTokenRequired ? 'Enter the Owner Token printed in your terminal' : 'Enter the Owner Token')}"${ownerTokenRequired ? ' required' : ''}>
        <div class="hint">${isZh ? '请粘贴终端输出、owner-token.txt 或管理后台“复制”按钮获取的 48 位令牌。' : (ownerTokenRequired ? 'Approval requires the Owner Token printed in your terminal (also saved in owner-token.txt in the LocalMCP state directory).' : 'Enter the Owner Token to approve access.')}</div>
      </div>` : ''}
      <div class="actions">
        <button type="submit" name="decision" value="approve" class="btn-approve">${isZh ? '批准授权' : 'Approve Access'}</button>
        <button type="submit" name="decision" value="deny" class="btn-deny">${isZh ? '拒绝' : 'Deny'}</button>
      </div>
    </form>
    <div class="foot">${isZh ? '令牌保存在本地 oauth.json，可用工具严格遵循当前管理后台设置的权限模式。' : 'Tokens are stored locally in oauth.json. Tool availability follows the --allow-write / --allow-shell mode of the server.'}</div>
  </main>
  <script>
    (function () {
      var nonce = ${JSON.stringify(nonce)};
      var timer = setInterval(function () {
        fetch('/oauth/authorize/status?nonce=' + encodeURIComponent(nonce), { cache: 'no-store' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            if (!d) return;
            if (d.status === 'completed' && d.redirectLocation) {
              clearInterval(timer);
              window.location.href = d.redirectLocation;
            } else if (d.status === 'expired') {
              clearInterval(timer);
            }
          })
          .catch(function () {});
      }, 1500);
    })();
  </script>
</body>
</html>`;
}

/**
 * Creates a zero-dependency OAuth 2.0 manager persisted at <stateDir>/oauth.json.
 */
export function createOAuthManager({
  stateDir,
  host = '127.0.0.1',
  getPort = () => 8766,
  corsHeaders = DEFAULT_CORS_HEADERS,
  expectedToken = '',
  authEnabled = true,
  publicBaseUrl = '',
  forcePublicOrigin = false,
  accessTokenTtlSec = ACCESS_TOKEN_TTL_SEC,
  refreshTokenTtlSec = Math.round(REFRESH_TOKEN_TTL_MS / 1000),
  authCodeTtlSec = Math.round(AUTH_CODE_TTL_MS / 1000),
  onPendingChange = null,
} = {}) {
  let currentExpectedToken = typeof expectedToken === 'string' ? expectedToken : '';
  let currentPublicBaseUrl = typeof publicBaseUrl === 'string' ? publicBaseUrl.trim().replace(/\/+$/, '') : '';
  let currentForcePublicOrigin = forcePublicOrigin === true;
  let currentAccessTokenTtlSec = Number.isFinite(Number(accessTokenTtlSec)) && Number(accessTokenTtlSec) >= 60 ? Math.trunc(Number(accessTokenTtlSec)) : ACCESS_TOKEN_TTL_SEC;
  let currentRefreshTokenTtlMs = Number.isFinite(Number(refreshTokenTtlSec)) && Number(refreshTokenTtlSec) >= 300 ? Math.trunc(Number(refreshTokenTtlSec)) * 1000 : REFRESH_TOKEN_TTL_MS;
  let currentAuthCodeTtlMs = Number.isFinite(Number(authCodeTtlSec)) && Number(authCodeTtlSec) >= 30 ? Math.trunc(Number(authCodeTtlSec)) * 1000 : AUTH_CODE_TTL_MS;
  let pendingChangeCallback = typeof onPendingChange === 'function' ? onPendingChange : null;
  const isEffectiveAuthEnabled = () => Boolean(authEnabled && currentExpectedToken.length > 0);

  function notifyPendingChanged() {
    if (typeof pendingChangeCallback === 'function') {
      try { pendingChangeCallback(listPendingAuthorizations()); } catch (_) { /* ignore */ }
    }
  }
  const dir = path.resolve(stateDir);
  const oauthFilePath = path.join(dir, 'oauth.json');

  const pendingNonces = new Map(); // nonce -> { client_id, redirect_uri, state, scope, code_challenge, code_challenge_method, expiresAt }
  const authCodes = new Map(); // code -> { client_id, redirect_uri, scope, code_challenge, code_challenge_method, expiresAt }

  let store = {
    clients: {},
    accessTokens: {},
    refreshTokens: {},
  };
  let cachedMeta = null; // null = unknown/untrusted, { exists: false }, or { exists: true, dev, ino, size, mtimeNs, ctimeNs }
  let earliestExpiryAt = Infinity;

  function hasOwn(obj, key) {
    return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
  }

  function readFileMeta(filePath) {
    try {
      const st = fs.statSync(filePath, { bigint: true });
      if (!st.isFile()) return null;
      return {
        exists: true,
        dev: st.dev,
        ino: st.ino,
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') return { exists: false };
      return null;
    }
  }

  function sameFileMeta(a, b) {
    if (!a || !b) return false;
    if (!a.exists && !b.exists) return true;
    if (a.exists !== b.exists) return false;
    return (
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.size === b.size &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs
    );
  }

  function computeEarliestExpiry(s) {
    let min = Infinity;
    for (const rec of Object.values((s && s.accessTokens) || {})) {
      if (rec && typeof rec.expiresAt === 'number' && rec.expiresAt < min) {
        min = rec.expiresAt;
      }
    }
    for (const rec of Object.values((s && s.refreshTokens) || {})) {
      if (rec && typeof rec.expiresAt === 'number' && rec.expiresAt < min) {
        min = rec.expiresAt;
      }
    }
    return min;
  }

  function pruneMapEntries(obj, now, maxCount) {
    const entries = Object.entries(obj || {}).filter(([, v]) => {
      if (!v || typeof v !== 'object') return false;
      if (typeof v.expiresAt === 'number' && v.expiresAt <= now) return false;
      return true;
    });
    if (entries.length > maxCount) {
      entries.sort((a, b) => (Number(a[1].createdAt) || Number(a[1].client_id_issued_at) || 0) - (Number(b[1].createdAt) || Number(b[1].client_id_issued_at) || 0));
      entries.splice(0, entries.length - maxCount);
    }
    return Object.fromEntries(entries);
  }

  function loadStore() {
    const now = Date.now();
    const meta = readFileMeta(oauthFilePath);
    if (meta && cachedMeta && sameFileMeta(cachedMeta, meta)) {
      if (meta.exists && now >= earliestExpiryAt) {
        store.accessTokens = pruneMapEntries(store.accessTokens, now, MAX_TOKENS);
        store.refreshTokens = pruneMapEntries(store.refreshTokens, now, MAX_TOKENS);
        earliestExpiryAt = computeEarliestExpiry(store);
      }
      return store;
    }
    if (meta && !meta.exists) {
      store = { clients: {}, accessTokens: {}, refreshTokens: {} };
      earliestExpiryAt = Infinity;
      cachedMeta = meta;
      return store;
    }
    try {
      const raw = fs.readFileSync(oauthFilePath, 'utf8').trim();
      const afterMeta = meta ? readFileMeta(oauthFilePath) : null;
      if (!raw) {
        store = { clients: {}, accessTokens: {}, refreshTokens: {} };
        earliestExpiryAt = Infinity;
        cachedMeta = (meta && afterMeta && sameFileMeta(meta, afterMeta)) ? afterMeta : null;
        return store;
      }
      const parsed = JSON.parse(raw);
      store = {
        clients: (parsed && parsed.clients && typeof parsed.clients === 'object' && !Array.isArray(parsed.clients)) ? parsed.clients : {},
        accessTokens: pruneMapEntries(parsed && parsed.accessTokens, now, MAX_TOKENS),
        refreshTokens: pruneMapEntries(parsed && parsed.refreshTokens, now, MAX_TOKENS),
      };
      earliestExpiryAt = computeEarliestExpiry(store);
      cachedMeta = (meta && afterMeta && sameFileMeta(meta, afterMeta)) ? afterMeta : null;
      return store;
    } catch (_) {
      store = { clients: {}, accessTokens: {}, refreshTokens: {} };
      earliestExpiryAt = Infinity;
      // Do not cache read/parse failures so the next call retries once the file recovers.
      cachedMeta = null;
      return store;
    }
  }

  function saveStore() {
    const now = Date.now();
    store.clients = pruneMapEntries(store.clients, now, MAX_CLIENTS);
    store.accessTokens = pruneMapEntries(store.accessTokens, now, MAX_TOKENS);
    store.refreshTokens = pruneMapEntries(store.refreshTokens, now, MAX_TOKENS);
    earliestExpiryAt = computeEarliestExpiry(store);
    // Invalidate before writing so a thrown error or concurrent rename never leaves stale metadata cached.
    cachedMeta = null;

    fs.mkdirSync(dir, { recursive: true });
    const payload = JSON.stringify(store, null, 2) + '\n';
    const tmpFile = `${oauthFilePath}.${process.pid}.${now}.${crypto.randomBytes(4).toString('hex')}.tmp`;

    try {
      fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
      const tmpMeta = readFileMeta(tmpFile);
      fs.renameSync(tmpFile, oauthFilePath);
      const afterMeta = readFileMeta(oauthFilePath);
      if (tmpMeta && afterMeta && tmpMeta.exists && afterMeta.exists &&
          tmpMeta.dev === afterMeta.dev && tmpMeta.ino === afterMeta.ino && tmpMeta.size === afterMeta.size) {
        cachedMeta = afterMeta;
      } else {
        cachedMeta = null;
      }
    } catch (_) {
      let fallbackOk = false;
      try {
        fs.writeFileSync(oauthFilePath, payload, { encoding: 'utf8', mode: 0o600 });
        try { fs.chmodSync(oauthFilePath, 0o600); } catch (__) { /* best-effort on Windows */ }
        fallbackOk = true;
      } catch (__) { /* ignore */ }
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch (__) { /* ignore */ }
      cachedMeta = fallbackOk ? readFileMeta(oauthFilePath) : null;
    }
  }

  function pruneInMemory() {
    const now = Date.now();
    for (const [k, v] of pendingNonces.entries()) {
      if (!v || v.expiresAt <= now) pendingNonces.delete(k);
    }
    while (pendingNonces.size > MAX_PENDING_NONCES) {
      const oldest = pendingNonces.keys().next().value;
      if (!oldest) break;
      pendingNonces.delete(oldest);
    }
    for (const [k, v] of authCodes.entries()) {
      if (!v || v.expiresAt <= now) authCodes.delete(k);
    }
    while (authCodes.size > MAX_AUTH_CODES) {
      const oldest = authCodes.keys().next().value;
      if (!oldest) break;
      authCodes.delete(oldest);
    }
  }

  loadStore();

  function getOrigin(req) {
    return getRequestOrigin(req, host, getPort(), {
      publicBaseUrl: currentPublicBaseUrl,
      forcePublicOrigin: currentForcePublicOrigin,
    });
  }

  function requestWantsHtml(req) {
    return /text\/html/i.test(String((req.headers && req.headers.accept) || ''));
  }

  // Rebuild a fresh GET /oauth/authorize URL from the consent form fields, so a dead
  // consent page can offer a one-click retry without asking the user to re-add the connector.
  function authorizeRetryUrl(req, body, pending) {
    const src = body || {};
    const clientId = typeof src.client_id === 'string' && src.client_id.trim()
      ? src.client_id.trim()
      : (pending ? pending.client_id : '');
    const redirectUri = typeof src.redirect_uri === 'string' && src.redirect_uri.trim()
      ? src.redirect_uri.trim()
      : (pending ? pending.redirect_uri : '');
    if (!clientId || !redirectUri) return '';
    const u = new URL('/oauth/authorize', getOrigin(req));
    u.searchParams.set('response_type', 'code');
    u.searchParams.set('client_id', clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    const state = typeof src.state === 'string' ? src.state : (pending ? pending.state : '');
    if (state) u.searchParams.set('state', state);
    const scope = typeof src.scope === 'string' && src.scope.trim()
      ? src.scope.trim()
      : ((pending && pending.scope) || 'mcp:tools');
    u.searchParams.set('scope', scope);
    const challenge = typeof src.code_challenge === 'string' ? src.code_challenge : (pending ? pending.code_challenge : '');
    if (challenge) u.searchParams.set('code_challenge', challenge);
    const method = typeof src.code_challenge_method === 'string' ? src.code_challenge_method : (pending ? pending.code_challenge_method : '');
    if (method) u.searchParams.set('code_challenge_method', method);
    return u.toString();
  }

  function sendAuthorizeError(req, res, { status, code, description, title, badge, message, retryUrl }) {
    if (requestWantsHtml(req)) {
      writeHtml(res, status, renderAuthorizeErrorPage({
        origin: getOrigin(req),
        badge: badge || code,
        title: title || '授权请求失败',
        message: message || description,
        retryUrl,
      }), corsHeaders);
    } else {
      writeJson(res, status, { error: code, error_description: description }, corsHeaders);
    }
  }

  function verifyAccessTokenInfo(bearerToken) {
    if (typeof bearerToken !== 'string' || !bearerToken) return null;
    const now = Date.now();
    loadStore();
    const rec = hasOwn(store.accessTokens, bearerToken) ? store.accessTokens[bearerToken] : null;
    if (!rec || typeof rec !== 'object') return null;
    if (typeof rec.expiresAt !== 'number' || rec.expiresAt <= now) {
      delete store.accessTokens[bearerToken];
      return null;
    }
    if (!safeEqual(bearerToken, rec.token || bearerToken)) return null;
    const client = (rec.client_id && hasOwn(store.clients, rec.client_id)) ? store.clients[rec.client_id] : null;
    return {
      ok: true,
      clientId: rec.client_id || null,
      clientName: (client && client.client_name) || rec.client_id || 'OAuth Client',
      scope: rec.scope || 'mcp:tools',
      maxMode: (client && typeof client.maxMode === 'string') ? client.maxMode : null,
    };
  }

  function verifyAccessToken(bearerToken) {
    return Boolean(verifyAccessTokenInfo(bearerToken));
  }

  function issueTokenPair(clientId, scope = 'mcp:tools') {
    const now = Date.now();
    const accessToken = 'gba_' + crypto.randomBytes(24).toString('base64url');
    const refreshToken = 'gbr_' + crypto.randomBytes(24).toString('base64url');
    const finalScope = (typeof scope === 'string' && scope.trim()) ? scope.trim() : 'mcp:tools';

    store.accessTokens[accessToken] = {
      token: accessToken,
      client_id: clientId,
      scope: finalScope,
      createdAt: now,
      expiresAt: now + currentAccessTokenTtlSec * 1000,
    };
    store.refreshTokens[refreshToken] = {
      token: refreshToken,
      client_id: clientId,
      scope: finalScope,
      createdAt: now,
      expiresAt: now + currentRefreshTokenTtlMs,
    };
    saveStore();

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: currentAccessTokenTtlSec,
      refresh_token: refreshToken,
      scope: finalScope,
    };
  }

  async function handleRegister(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, { error: 'invalid_request', error_description: err.message }, corsHeaders);
      return;
    }

    let body;
    try {
      body = rawBody.trim() ? JSON.parse(rawBody) : null;
    } catch (_) {
      body = null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      writeJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Request body must be a JSON object' }, corsHeaders);
      return;
    }

    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 20) {
      writeJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be a non-empty array of valid http/https URLs',
      }, corsHeaders);
      return;
    }

    const normalizedUris = [];
    for (const uri of redirectUris) {
      if (!isValidHttpUrl(uri)) {
        writeJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: `Invalid redirect_uri: ${String(uri)}`,
        }, corsHeaders);
        return;
      }
      if (!normalizedUris.includes(uri)) normalizedUris.push(uri);
    }

    const authMethod = body.token_endpoint_auth_method !== undefined
      ? String(body.token_endpoint_auth_method)
      : 'none';
    if (authMethod !== 'none' && authMethod !== 'client_secret_post') {
      writeJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: 'token_endpoint_auth_method must be "none" or "client_secret_post"',
      }, corsHeaders);
      return;
    }

    const grantTypes = Array.isArray(body.grant_types) && body.grant_types.length > 0
      ? body.grant_types.map(String)
      : ['authorization_code', 'refresh_token'];
    const responseTypes = Array.isArray(body.response_types) && body.response_types.length > 0
      ? body.response_types.map(String)
      : ['code'];
    const clientName = (typeof body.client_name === 'string' && body.client_name.trim())
      ? body.client_name.trim().slice(0, 128)
      : 'MCP OAuth Client';

    const clientId = 'gb_' + crypto.randomBytes(16).toString('hex');
    const clientSecret = authMethod === 'client_secret_post'
      ? 'gbs_' + crypto.randomBytes(24).toString('hex')
      : undefined;
    const issuedAt = Math.floor(Date.now() / 1000);

    const record = {
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_name: clientName,
      redirect_uris: normalizedUris,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    };

    loadStore();
    store.clients[clientId] = record;
    saveStore();

    writeJson(res, 201, record, corsHeaders);
  }

  function handleAuthorizeGet(req, res, urlObj) {
    const sp = urlObj.searchParams;
    const responseType = sp.get('response_type') || '';
    const clientId = sp.get('client_id') || '';
    const redirectUri = sp.get('redirect_uri') || '';
    const state = sp.get('state') || '';
    const scope = (sp.get('scope') || 'mcp:tools').trim() || 'mcp:tools';
    const codeChallenge = sp.get('code_challenge') || '';
    const rawMethod = sp.get('code_challenge_method') || '';

    if (!clientId) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'client_id is required' }, corsHeaders);
      return;
    }
    loadStore();
    const client = hasOwn(store.clients, clientId) ? store.clients[clientId] : null;
    if (!client) {
      writeJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id' }, corsHeaders);
      return;
    }

    if (!redirectUri || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri)) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'redirect_uri is missing or not registered for this client' }, corsHeaders);
      return;
    }

    if (responseType !== 'code') {
      writeJson(res, 400, { error: 'unsupported_response_type', error_description: 'Only response_type=code is supported' }, corsHeaders);
      return;
    }

    let codeChallengeMethod = '';
    if (codeChallenge) {
      codeChallengeMethod = rawMethod || 'plain';
      if (codeChallengeMethod !== 'S256' && codeChallengeMethod !== 'plain') {
        writeJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge_method must be S256 or plain' }, corsHeaders);
        return;
      }
    } else if (rawMethod && rawMethod !== 'S256' && rawMethod !== 'plain') {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge_method must be S256 or plain' }, corsHeaders);
      return;
    }

    pruneInMemory();
    // The consent form applies the same token requirement on loopback and public URLs.
    const ownerTokenRequired = isEffectiveAuthEnabled();
    const nonce = crypto.randomBytes(18).toString('base64url');
    pendingNonces.set(nonce, {
      client_id: clientId,
      client_name: client.client_name || clientId,
      redirect_uri: redirectUri,
      state,
      scope,
      code_challenge: codeChallenge,
      code_challenge_method: codeChallengeMethod,
      requireOwnerToken: ownerTokenRequired,
      createdAt: Date.now(),
      expiresAt: Date.now() + NONCE_TTL_MS,
    });
    notifyPendingChanged();

    const origin = getOrigin(req);
    const acceptLang = String((req.headers && req.headers['accept-language']) || '').trim().toLowerCase();
    const lang = acceptLang.startsWith('zh') ? 'zh' : 'en';
    const html = renderApprovalPage({
      origin,
      clientName: client.client_name,
      clientId,
      redirectUri,
      scope,
      state,
      codeChallenge,
      codeChallengeMethod,
      nonce,
      authEnabled: isEffectiveAuthEnabled(),
      ownerTokenRequired,
      lang,
    });

    writeHtml(res, 200, html, corsHeaders);
  }

  function handleAuthorizeStatusGet(res, urlObj) {
    pruneInMemory();
    const nonce = (urlObj.searchParams.get('nonce') || '').trim();
    if (!nonce) {
      writeJson(res, 400, { status: 'invalid' }, corsHeaders);
      return;
    }
    const pending = pendingNonces.get(nonce);
    if (!pending || pending.expiresAt <= Date.now()) {
      writeJson(res, 200, { status: 'expired' }, corsHeaders);
      return;
    }
    if (pending.completed && pending.redirectLocation) {
      writeJson(res, 200, { status: 'completed', redirectLocation: pending.redirectLocation }, corsHeaders);
      return;
    }
    writeJson(res, 200, { status: 'pending' }, corsHeaders);
  }

  async function handleAuthorizePost(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      sendAuthorizeError(req, res, {
        status: err.statusCode || 400, code: 'invalid_request', description: err.message,
        title: '请求无效', message: err.message,
      });
      return;
    }

    const body = parseFormOrJsonBody(req, rawBody);
    if (!body) {
      sendAuthorizeError(req, res, {
        status: 400, code: 'invalid_request', description: 'Invalid request body',
        title: '请求无效', message: '同意页提交的表单无法解析，请回到网页端重新连接。',
      });
      return;
    }

    pruneInMemory();
    const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
    const pending = nonce ? pendingNonces.get(nonce) : null;
    if (!pending || pending.expiresAt <= Date.now()) {
      if (nonce) pendingNonces.delete(nonce);
      sendAuthorizeError(req, res, {
        status: 400,
        code: 'invalid_request',
        description: 'Invalid or expired authorization nonce',
        badge: 'AUTHORIZATION_EXPIRED',
        title: '授权页面已失效',
        message: '这个同意页已经提交过、超过 10 分钟，或者 LocalMCP 重启过。请点击下面的按钮重新获取同意页，再输入 Owner Token。',
        retryUrl: authorizeRetryUrl(req, body, null),
      });
      return;
    }

    // Duplicate submission (browser retry or tunnel resend): replay the cached redirect
    // instead of failing with "Invalid or expired authorization nonce". The authorization
    // code itself stays single-use at the token endpoint and expires in 120 seconds.
    if (pending.completed && pending.redirectLocation) {
      writeEmpty(res, 302, { ...corsHeaders, Location: pending.redirectLocation });
      return;
    }

    const reqClientId = typeof body.client_id === 'string' && body.client_id.trim()
      ? body.client_id.trim()
      : pending.client_id;
    const reqRedirectUri = typeof body.redirect_uri === 'string' && body.redirect_uri.trim()
      ? body.redirect_uri.trim()
      : pending.redirect_uri;

    if (reqClientId !== pending.client_id || reqRedirectUri !== pending.redirect_uri) {
      sendAuthorizeError(req, res, {
        status: 400, code: 'invalid_request',
        description: 'client_id or redirect_uri does not match authorization request',
        title: '授权请求不匹配',
        message: '提交的客户端或回调地址与当前授权请求不一致，请回到网页端重新发起连接。',
        retryUrl: authorizeRetryUrl(req, body, pending),
      });
      return;
    }

    loadStore();
    const client = hasOwn(store.clients, pending.client_id) ? store.clients[pending.client_id] : null;
    if (!client || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(pending.redirect_uri)) {
      sendAuthorizeError(req, res, {
        status: 400, code: 'invalid_client',
        description: 'Client or redirect_uri is no longer valid',
        title: '客户端已失效',
        message: '这个 OAuth 客户端已被吊销或不再有效，请回到网页端重新添加连接器。',
      });
      return;
    }

    const decision = typeof body.decision === 'string' ? body.decision.trim().toLowerCase() : 'deny';
    let targetUrl;
    try {
      targetUrl = new URL(pending.redirect_uri);
    } catch (_) {
      sendAuthorizeError(req, res, {
        status: 400, code: 'invalid_request', description: 'Invalid redirect_uri',
        title: '回调地址无效', message: '回调地址不是合法 URL，请回到网页端重新添加连接器。',
      });
      return;
    }

    if (decision === 'approve') {
      const providedOwnerToken = typeof body.owner_token === 'string' ? body.owner_token.trim() : '';
      const mustVerifyOwnerToken = isEffectiveAuthEnabled();
      if (mustVerifyOwnerToken) {
        if (!providedOwnerToken || !safeEqual(providedOwnerToken, currentExpectedToken)) {
          // Keep the nonce alive for a few retries: a typo (or copying the masked token
          // from the panel) must not force the user to restart the whole connector flow.
          pending.failedAttempts = (pending.failedAttempts || 0) + 1;
          const remaining = MAX_NONCE_FAILED_ATTEMPTS - pending.failedAttempts;
          if (remaining <= 0) pendingNonces.delete(nonce);
          const reasonCode = 'OWNER_TOKEN_REQUIRED';
          const errHtml = renderOwnerTokenErrorPage({
            origin: getOrigin(req),
            clientName: client.client_name,
            clientId: pending.client_id,
            reasonCode,
            message: remaining <= 0
              ? 'Owner Token 连续输错多次，这个同意页已失效。请回到网页端重新连接，获取新的同意页。'
              : (!providedOwnerToken
                ? '没有填写 Owner Token。请粘贴完整令牌后再试。'
                : 'Owner Token 不正确。请确认复制的是完整令牌（不是面板里脱敏显示的片段），注意不要带多余空格或换行。'),
            retryUrl: remaining > 0 ? authorizeRetryUrl(req, body, pending) : '',
          });
          writeHtml(res, 403, errHtml, corsHeaders);
          return;
        }
      }

      const code = crypto.randomBytes(24).toString('base64url');
      authCodes.set(code, {
        client_id: pending.client_id,
        redirect_uri: pending.redirect_uri,
        scope: pending.scope || 'mcp:tools',
        code_challenge: pending.code_challenge || '',
        code_challenge_method: pending.code_challenge_method || '',
        expiresAt: Date.now() + currentAuthCodeTtlMs,
      });
      targetUrl.searchParams.set('code', code);
      if (pending.state) targetUrl.searchParams.set('state', pending.state);
    } else if (decision === 'deny') {
      targetUrl.searchParams.set('error', 'access_denied');
      targetUrl.searchParams.set('error_description', 'User denied the authorization request');
      if (pending.state) targetUrl.searchParams.set('state', pending.state);
    } else {
      sendAuthorizeError(req, res, {
        status: 400, code: 'invalid_request', description: 'decision must be approve or deny',
        title: '请求无效', message: '未知的授权操作，请回到网页端重新连接。',
        retryUrl: authorizeRetryUrl(req, body, pending),
      });
      return;
    }

    pending.completed = true;
    pending.redirectLocation = targetUrl.toString();
    notifyPendingChanged();
    writeEmpty(res, 302, {
      ...corsHeaders,
      Location: pending.redirectLocation,
    });
  }

  async function handleTokenPost(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, { error: 'invalid_request', error_description: err.message }, corsHeaders);
      return;
    }

    const body = parseFormOrJsonBody(req, rawBody);
    if (!body) {
      writeJson(res, 400, { error: 'invalid_request', error_description: 'Invalid token request body' }, corsHeaders);
      return;
    }

    const basic = parseBasicAuth(req);
    const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
    const clientId = (typeof body.client_id === 'string' && body.client_id.trim())
      ? body.client_id.trim()
      : (basic ? basic.client_id : '');
    const clientSecret = (typeof body.client_secret === 'string' && body.client_secret)
      ? body.client_secret
      : (basic ? basic.client_secret : '');

    pruneInMemory();

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri.trim() : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';

      if (!code) {
        writeJson(res, 400, { error: 'invalid_request', error_description: 'code is required' }, corsHeaders);
        return;
      }

      const rec = authCodes.get(code);
      // One-time code: invalidate immediately upon lookup
      authCodes.delete(code);

      if (!rec || rec.expiresAt <= Date.now()) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired authorization code' }, corsHeaders);
        return;
      }

      if (clientId && clientId !== rec.client_id) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' }, corsHeaders);
        return;
      }

      if (redirectUri && redirectUri !== rec.redirect_uri) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, corsHeaders);
        return;
      }

      loadStore();
      const client = hasOwn(store.clients, rec.client_id) ? store.clients[rec.client_id] : null;
      if (!client) {
        writeJson(res, 400, { error: 'invalid_client', error_description: 'Client no longer registered' }, corsHeaders);
        return;
      }

      if (client.token_endpoint_auth_method === 'client_secret_post') {
        if (!clientSecret || !safeEqual(clientSecret, client.client_secret)) {
          writeJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client_secret' }, corsHeaders);
          return;
        }
      }

      if (rec.code_challenge) {
        if (!codeVerifier) {
          writeJson(res, 400, { error: 'invalid_grant', error_description: 'code_verifier is required for PKCE' }, corsHeaders);
          return;
        }
        const computed = rec.code_challenge_method === 'S256'
          ? crypto.createHash('sha256').update(codeVerifier, 'utf8').digest('base64url')
          : codeVerifier;
        if (!safeEqual(computed, rec.code_challenge)) {
          writeJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier verification failed' }, corsHeaders);
          return;
        }
      }

      const tokenResponse = issueTokenPair(rec.client_id, rec.scope);
      writeJson(res, 200, tokenResponse, corsHeaders);
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      if (!refreshToken) {
        writeJson(res, 400, { error: 'invalid_request', error_description: 'refresh_token is required' }, corsHeaders);
        return;
      }

      loadStore();
      const stored = hasOwn(store.refreshTokens, refreshToken) ? store.refreshTokens[refreshToken] : null;
      if (!stored || typeof stored.expiresAt !== 'number' || stored.expiresAt <= Date.now()) {
        if (stored) {
          delete store.refreshTokens[refreshToken];
          saveStore();
        }
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired refresh_token' }, corsHeaders);
        return;
      }

      if (clientId && clientId !== stored.client_id) {
        writeJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' }, corsHeaders);
        return;
      }

      const client = hasOwn(store.clients, stored.client_id) ? store.clients[stored.client_id] : null;
      if (client && client.token_endpoint_auth_method === 'client_secret_post') {
        if (!clientSecret || !safeEqual(clientSecret, client.client_secret)) {
          writeJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client_secret' }, corsHeaders);
          return;
        }
      }

      // Rotate refresh token
      delete store.refreshTokens[refreshToken];
      const tokenResponse = issueTokenPair(stored.client_id, stored.scope);
      writeJson(res, 200, tokenResponse, corsHeaders);
      return;
    }

    writeJson(res, 400, {
      error: 'unsupported_grant_type',
      error_description: `Unsupported grant_type: ${grantType || '(missing)'}`,
    }, corsHeaders);
  }

  /**
   * Handles OAuth 2.0 discovery and protocol routes.
   * Returns true if the request matched an OAuth route, false otherwise.
   */
  async function handleRequest(req, res, urlObj) {
    const method = (req.method || 'GET').toUpperCase();
    const pathname = urlObj.pathname;

    // LocalMCP hardening: reject cross-origin browser POSTs (CSRF).
    // Server-side OAuth clients send no Origin header and are unaffected.
    if (method === 'POST') {
      const originHeader = firstHeaderValue(req.headers && req.headers.origin);
      if (originHeader) {
        let sameOrigin = false;
        try {
          const o = new URL(originHeader);
          const headers = req.headers || {};
          const rawHost = firstHeaderValue(headers['x-forwarded-host']) || firstHeaderValue(headers.host) || '';
          const effectiveHost = rawHost.replace(/[\r\n\s]/g, '').toLowerCase();
          // Compare the Host only: TLS-terminating tunnels may omit or vary
          // X-Forwarded-Proto, and a same-host http/https mismatch is not a
          // cross-site request. A foreign Origin host is still rejected.
          sameOrigin = (o.protocol === 'http:' || o.protocol === 'https:')
            && !!effectiveHost
            && o.host.toLowerCase() === effectiveHost;
        } catch (_) {
          sameOrigin = false;
        }
        if (!sameOrigin) {
          writeJson(res, 403, {
            error: 'invalid_request',
            error_description: 'Cross-origin request rejected',
          }, corsHeaders);
          return true;
        }
      }
    }

    // RFC 9728: OAuth Protected Resource Metadata
    // RFC 9728: OAuth Protected Resource Metadata (including path-scoped /r/<slot>/mcp)
    const slotWellKnownMatch = pathname.match(/^\/\.well-known\/oauth-protected-resource\/r\/([^/]+)\/mcp\/?$/);
    if (
      pathname === '/.well-known/oauth-protected-resource' ||
      pathname === '/.well-known/oauth-protected-resource/' ||
      pathname === '/.well-known/oauth-protected-resource/mcp' ||
      pathname === '/.well-known/oauth-protected-resource/mcp/' ||
      slotWellKnownMatch
    ) {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'GET') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET' }, { ...corsHeaders, Allow: 'GET, OPTIONS' });
        return true;
      }
      const origin = getOrigin(req);
      const resourcePath = slotWellKnownMatch
        ? `/r/${encodeURIComponent(decodeURIComponent(slotWellKnownMatch[1]))}/mcp`
        : '/mcp';
      writeJson(res, 200, {
        resource: `${origin}${resourcePath}`,
        resource_name: 'LocalMCP',
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:tools'],
      }, corsHeaders);
      return true;
    }

    // RFC 8414: OAuth Authorization Server Metadata
    if (
      pathname === '/.well-known/oauth-authorization-server' ||
      pathname === '/.well-known/oauth-authorization-server/'
    ) {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'GET') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET' }, { ...corsHeaders, Allow: 'GET, OPTIONS' });
        return true;
      }
      const origin = getOrigin(req);
      writeJson(res, 200, {
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        registration_endpoint: `${origin}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256', 'plain'],
        token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      }, corsHeaders);
      return true;
    }

    // RFC 7591: Dynamic Client Registration
    if (pathname === '/oauth/register' || pathname === '/oauth/register/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'POST') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use POST /oauth/register' }, { ...corsHeaders, Allow: 'POST, OPTIONS' });
        return true;
      }
      await handleRegister(req, res);
      return true;
    }

    // Authorization Endpoint (GET approval page, POST approval decision)
    if (pathname === '/oauth/authorize/status' || pathname === '/oauth/authorize/status/') {
      if (method !== 'GET') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET' }, { ...corsHeaders, Allow: 'GET' });
        return true;
      }
      handleAuthorizeStatusGet(res, urlObj);
      return true;
    }

    if (pathname === '/oauth/authorize' || pathname === '/oauth/authorize/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method === 'GET') {
        handleAuthorizeGet(req, res, urlObj);
        return true;
      }
      if (method === 'POST') {
        await handleAuthorizePost(req, res);
        return true;
      }
      writeJson(res, 405, { error: 'invalid_request', error_description: 'Use GET or POST /oauth/authorize' }, { ...corsHeaders, Allow: 'GET, POST, OPTIONS' });
      return true;
    }

    // Token Endpoint (authorization_code & refresh_token)
    if (pathname === '/oauth/token' || pathname === '/oauth/token/') {
      if (method === 'OPTIONS') {
        writeEmpty(res, 204, corsHeaders);
        return true;
      }
      if (method !== 'POST') {
        writeJson(res, 405, { error: 'invalid_request', error_description: 'Use POST /oauth/token' }, { ...corsHeaders, Allow: 'POST, OPTIONS' });
        return true;
      }
      await handleTokenPost(req, res);
      return true;
    }

    return false;
  }

  /**
   * LocalMCP admin operation: revoke every registered OAuth client and all
   * access/refresh tokens. The static Owner Token is NOT affected.
   */
  function revokeAll() {
    loadStore();
    const counts = {
      clients: Object.keys(store.clients).length,
      accessTokens: Object.keys(store.accessTokens).length,
      refreshTokens: Object.keys(store.refreshTokens).length,
    };
    store = { clients: {}, accessTokens: {}, refreshTokens: {} };
    pendingNonces.clear();
    authCodes.clear();
    saveStore();
    notifyPendingChanged();
    return counts;
  }

  function listPendingAuthorizations() {
    pruneInMemory();
    const now = Date.now();
    const list = [];
    for (const [nonce, rec] of pendingNonces.entries()) {
      if (!rec || rec.completed || rec.expiresAt <= now) continue;
      list.push({
        nonce,
        clientId: rec.client_id,
        clientName: rec.client_name || rec.client_id,
        redirectUri: rec.redirect_uri,
        scope: rec.scope || 'mcp:tools',
        createdAt: rec.createdAt || now,
        expiresAt: rec.expiresAt,
      });
    }
    list.sort((a, b) => b.createdAt - a.createdAt);
    return list;
  }

  function resolvePendingAuthorization(nonce, decision) {
    pruneInMemory();
    const key = typeof nonce === 'string' ? nonce.trim() : '';
    const pending = key ? pendingNonces.get(key) : null;
    if (!pending || pending.expiresAt <= Date.now()) {
      if (key) pendingNonces.delete(key);
      notifyPendingChanged();
      return { ok: false, code: 'NONCE_EXPIRED', message: '授权请求不存在或已过期' };
    }
    if (pending.completed) {
      return { ok: true, alreadyCompleted: true, clientId: pending.client_id, clientName: pending.client_name || pending.client_id };
    }
    const act = String(decision || '').trim().toLowerCase();
    if (act !== 'approve' && act !== 'deny') {
      return { ok: false, code: 'INVALID_DECISION', message: 'decision 必须是 approve 或 deny' };
    }
    let targetUrl;
    try { targetUrl = new URL(pending.redirect_uri); } catch (_) {
      return { ok: false, code: 'INVALID_REDIRECT_URI', message: '回调地址无效' };
    }
    if (act === 'approve') {
      const code = 'gbc_' + crypto.randomBytes(24).toString('base64url');
      authCodes.set(code, {
        client_id: pending.client_id,
        redirect_uri: pending.redirect_uri,
        scope: pending.scope,
        code_challenge: pending.code_challenge,
        code_challenge_method: pending.code_challenge_method,
        expiresAt: Date.now() + currentAuthCodeTtlMs,
      });
      targetUrl.searchParams.set('code', code);
      if (pending.state) targetUrl.searchParams.set('state', pending.state);
    } else {
      targetUrl.searchParams.set('error', 'access_denied');
      targetUrl.searchParams.set('error_description', 'Owner denied the authorization request');
      if (pending.state) targetUrl.searchParams.set('state', pending.state);
    }
    pending.completed = true;
    pending.redirectLocation = targetUrl.toString();
    notifyPendingChanged();
    return {
      ok: true,
      decision: act,
      clientId: pending.client_id,
      clientName: pending.client_name || pending.client_id,
    };
  }

  function setClientMaxMode(clientId, maxMode) {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return { found: false, maxMode: null };
    const normalized = (maxMode === null || maxMode === undefined || maxMode === '' || maxMode === 'inherit')
      ? null
      : String(maxMode).trim().toLowerCase();
    if (normalized !== null && !['readonly', 'write', 'full'].includes(normalized)) {
      throw Object.assign(new Error('maxMode 必须是 null/inherit | readonly | write | full'), { code: 'INVALID_MODE' });
    }
    loadStore();
    const client = hasOwn(store.clients, id) ? store.clients[id] : null;
    if (!client) return { found: false, maxMode: null };
    if (normalized === null) delete client.maxMode;
    else client.maxMode = normalized;
    saveStore();
    return { found: true, client_id: id, client_name: client.client_name || id, maxMode: normalized };
  }

  function listClients() {
    loadStore();
    const accessByClient = new Map();
    const refreshByClient = new Map();
    for (const rec of Object.values(store.accessTokens || {})) {
      if (!rec || !rec.client_id) continue;
      accessByClient.set(rec.client_id, (accessByClient.get(rec.client_id) || 0) + 1);
    }
    for (const rec of Object.values(store.refreshTokens || {})) {
      if (!rec || !rec.client_id) continue;
      refreshByClient.set(rec.client_id, (refreshByClient.get(rec.client_id) || 0) + 1);
    }
    const clients = Object.values(store.clients || {}).map((c) => ({
      client_id: c.client_id,
      client_name: c.client_name || c.client_id,
      redirect_uris: Array.isArray(c.redirect_uris) ? [...c.redirect_uris] : [],
      scope: c.scope || 'mcp:tools',
      maxMode: typeof c.maxMode === 'string' ? c.maxMode : null,
      issuedAt: c.client_id_issued_at ? c.client_id_issued_at * 1000 : null,
      activeAccessTokens: accessByClient.get(c.client_id) || 0,
      activeRefreshTokens: refreshByClient.get(c.client_id) || 0,
    })).sort((a, b) => (b.issuedAt || 0) - (a.issuedAt || 0));
    return {
      clients,
      summary: {
        clientCount: clients.length,
        accessTokenCount: Object.keys(store.accessTokens || {}).length,
        refreshTokenCount: Object.keys(store.refreshTokens || {}).length,
      },
    };
  }

  function revokeClient(clientId) {
    const id = typeof clientId === 'string' ? clientId.trim() : '';
    if (!id) return { found: false, accessTokens: 0, refreshTokens: 0 };
    loadStore();
    const existed = hasOwn(store.clients, id);
    delete store.clients[id];
    let accessTokens = 0;
    let refreshTokens = 0;
    for (const [k, rec] of Object.entries(store.accessTokens || {})) {
      if (rec && rec.client_id === id) {
        delete store.accessTokens[k];
        accessTokens++;
      }
    }
    for (const [k, rec] of Object.entries(store.refreshTokens || {})) {
      if (rec && rec.client_id === id) {
        delete store.refreshTokens[k];
        refreshTokens++;
      }
    }
    for (const [k, rec] of pendingNonces.entries()) {
      if (rec && rec.client_id === id) pendingNonces.delete(k);
    }
    for (const [k, rec] of authCodes.entries()) {
      if (rec && rec.client_id === id) authCodes.delete(k);
    }
    if (existed || accessTokens > 0 || refreshTokens > 0) saveStore();
    return { found: existed, accessTokens, refreshTokens };
  }

  function updateOptions(patch = {}) {
    if (typeof patch.expectedToken === 'string') currentExpectedToken = patch.expectedToken;
    if (typeof patch.publicBaseUrl === 'string') currentPublicBaseUrl = patch.publicBaseUrl.trim().replace(/\/+$/, '');
    if (typeof patch.forcePublicOrigin === 'boolean') currentForcePublicOrigin = patch.forcePublicOrigin;
    if (Number.isFinite(Number(patch.accessTokenTtlSec)) && Number(patch.accessTokenTtlSec) >= 60) {
      currentAccessTokenTtlSec = Math.trunc(Number(patch.accessTokenTtlSec));
    }
    if (Number.isFinite(Number(patch.refreshTokenTtlSec)) && Number(patch.refreshTokenTtlSec) >= 300) {
      currentRefreshTokenTtlMs = Math.trunc(Number(patch.refreshTokenTtlSec)) * 1000;
    }
    if (Number.isFinite(Number(patch.authCodeTtlSec)) && Number(patch.authCodeTtlSec) >= 30) {
      currentAuthCodeTtlMs = Math.trunc(Number(patch.authCodeTtlSec)) * 1000;
    }
    if (patch.onPendingChange !== undefined) {
      pendingChangeCallback = typeof patch.onPendingChange === 'function' ? patch.onPendingChange : null;
    }
  }

  return {
    oauthFilePath,
    getOrigin,
    verifyAccessToken,
    verifyAccessTokenInfo,
    handleRequest,
    revokeAll,
    listClients,
    revokeClient,
    setClientMaxMode,
    listPendingAuthorizations,
    resolvePendingAuthorization,
    updateOptions,
  };
}
