// HTTP and stdio field handling shared by the main kernel and route editors.
export function formatKeyValueLines(obj, sep = ': ') {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj).map(([key, value]) => `${key}${sep}${value}`).join('\n');
}

export function parseKeyValueLines(text, sepChar = ':') {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf(sepChar);
    if (index <= 0) continue;
    out[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return out;
}

export async function fillDshBridge(ctx, fields, isCurrent = () => true) {
  const { httpUrlInput, httpTokenInput, httpHeadersInput, httpTimeoutInput, serverNameInput, typeSelect } = fields;
  const inputs = [httpUrlInput, httpTokenInput, httpHeadersInput, httpTimeoutInput, serverNameInput, typeSelect].filter(Boolean);
  const before = inputs.map((input) => input.value);
  let info;
  try {
    info = await ctx.api('GET', '/api/dsh/detect');
  } catch (err) {
    ctx.toast(`读取 DSH 凭据失败，已保留原配置。${err.message}`, 'err');
    return false;
  }
  const token = typeof info?.token === 'string' ? info.token.trim() : '';
  if (!token || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
      info.mcpUrl !== `http://127.0.0.1:${info.port}/mcp`) {
    ctx.toast('未读到有效的本机 DSH 桥接地址和凭据。请确认插件已启用，原配置已保留。', 'warn');
    return false;
  }
  if (!isCurrent() || inputs.some((input, i) => input.value !== before[i])) {
    ctx.toast('检测期间配置已更改，已保留你的输入。', 'warn');
    return false;
  }

  // Replace the whole HTTP identity together. Headers can contain the previous upstream's secrets.
  httpUrlInput.value = info.mcpUrl;
  httpTokenInput.value = token;
  httpHeadersInput.value = '';
  httpTimeoutInput.value = '180000';
  if (serverNameInput) serverNameInput.value = '';
  const count = info.health?.exposedCount;
  const status = Number.isInteger(count) ? `已开放 ${count} 个会话` : '服务在线';
  ctx.toast(info.healthy
    ? `已填入本机 DSH 桥接地址和凭据，${status}。请确认后保存。`
    : '已填入本机 DSH 桥接地址和凭据。服务暂未在线，请启动插件并测试连接后保存。', info.healthy ? 'ok' : 'warn');
  return true;
}
