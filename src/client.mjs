// LocalMCP — loopback admin API client used by the local CLI.

import { readRuntimeState } from './runtime.mjs';

export async function adminApi(runtime, method, pathname, body) {
  const url = `http://127.0.0.1:${runtime.port}${pathname}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'x-localmcp-admin': runtime.adminToken,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    throw new Error(`无法连接运行中的 LocalMCP（127.0.0.1:${runtime.port}）：${(err && err.message) || err}`);
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) { /* non-JSON */ }
  if (!res.ok || !json || json.ok === false) {
    const detail = json && json.error ? `${json.error.code}: ${json.error.message}` : `HTTP ${res.status}`;
    throw new Error(detail);
  }
  return json;
}

export function requireRuntime(stateDir) {
  const runtime = readRuntimeState(stateDir);
  if (!runtime) {
    throw new Error(`未找到运行中的 LocalMCP（状态目录 ${stateDir} 中没有 runtime.json）。请先运行 "localmcp start ..."，并用相同的 --state-dir。`);
  }
  return runtime;
}
