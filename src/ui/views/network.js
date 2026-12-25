// Network & Public Publishing view:
//   1. Public Publishing Mode (LocalMCP config; requires MCP restart)
//   2. One-click Public Reachability & Isolation Probe
//   3. FRP / Caddy / Nginx Reference Generator (standalone helper tool, NOT system config)
//   4. Local Listening Ports & Connection Limits (dedicated save footer)

import { el, copyText, downloadTextFile, createSettingRow, createEffectBadge, bindDirtyForm } from '../api.js';

const PROVIDERS = [
  { id: 'auto', title: 'Cloudflare Quick（默认）', desc: '零配置免费 trycloudflare.com 隧道，失败回退 SSH' },
  { id: 'tailscale', title: 'Tailscale Funnel', desc: '零成本永久固定 .ts.net HTTPS 域名（无需自有服务器）' },
  { id: 'external', title: '外部 FRP / 反向代理', desc: '由外部 frpc 或反代转发到固定端口（LocalMCP 不托管 frpc）' },
  { id: 'named', title: 'Cloudflare Named', desc: '使用 Tunnel Token 绑定自有域名' },
  { id: 'ssh', title: 'localhost.run SSH', desc: '使用本机 ssh 建立临时公网转发' },
  { id: 'none', title: '仅本机访问', desc: '仅监听本机地址，不对外发布' },
];

const FRP_DRAFT_KEY = 'localmcp.frp.generator.draft';

function loadFrpDraft(cfgFrp) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(FRP_DRAFT_KEY) || '{}') || {}; } catch (_) { saved = {}; }
  return {
    serverAddr: saved.serverAddr ?? (cfgFrp && cfgFrp.serverAddr) ?? '',
    serverPort: saved.serverPort ?? (cfgFrp && cfgFrp.serverPort) ?? 7000,
    proxyName: saved.proxyName ?? (cfgFrp && cfgFrp.proxyName) ?? 'localmcp',
    proxyType: saved.proxyType ?? (cfgFrp && cfgFrp.proxyType) ?? 'http',
    customDomain: saved.customDomain ?? (cfgFrp && cfgFrp.customDomain) ?? '',
    remotePort: saved.remotePort ?? (cfgFrp && cfgFrp.remotePort) ?? 18766,
  };
}

function saveFrpDraft(draft) {
  try { localStorage.setItem(FRP_DRAFT_KEY, JSON.stringify(draft)); } catch (_) { /* ignore */ }
}

export function renderNetworkView(root, ctx) {
  const st = ctx.status;
  const cfg = st.config;
  const mcpRunning = Boolean(st.mcp && st.mcp.running);
  const pubCfg = cfg.publishing || {};
  let selectedProvider = pubCfg.provider || 'auto';
  let activeSnippetTab = 'frpc';

  // =========================================================================
  // Card 1: Public Publishing Mode (LocalMCP config)
  // =========================================================================
  const publicBaseUrlInput = el('input', {
    id: 'cfgPublicBaseUrl',
    type: 'url',
    className: 'mono',
    placeholder: 'https://mcp.example.com',
    value: pubCfg.publicBaseUrl || '',
  });
  const forceOriginRow = createSettingRow({
    id: 'cfgForcePublicOrigin',
    title: 'OAuth 强制使用公网地址',
    desc: '防止前置 frps / Nginx 改写 Host 导致 OAuth 发现地址错误。',
    checked: pubCfg.forcePublicOrigin !== false,
  });
  const cfTokenInput = el('input', {
    id: 'cfgCfToken',
    type: 'password',
    className: 'mono',
    placeholder: '粘贴 Cloudflare Named Tunnel Token（仅 named 模式需要）',
    value: (pubCfg.cloudflared && pubCfg.cloudflared.tunnelToken) || '',
  });
  const cfAutoDlRow = createSettingRow({
    id: 'cfgCfAutoDownload',
    title: '缺失时自动下载 cloudflared',
    desc: '未检测到本机 cloudflared 时自动下载官方二进制到状态目录。',
    checked: !(pubCfg.cloudflared && pubCfg.cloudflared.autoDownload === false),
  });
  const sshBinInput = el('input', {
    id: 'cfgSshBin',
    type: 'text',
    className: 'mono',
    placeholder: '留空自动使用系统 ssh',
    value: (pubCfg.ssh && pubCfg.ssh.binPath) || '',
  });
  const tsInfo = st.tailscale || {};
  const tsBinInput = el('input', {
    id: 'cfgTailscaleBin',
    type: 'text',
    className: 'mono',
    placeholder: '留空自动检测 tailscale CLI',
    value: (pubCfg.tailscale && pubCfg.tailscale.binPath) || '',
  });

  const publicUrlSection = el('div', { className: 'stack' },
    el('div', { className: 'field' },
      el('label', { for: 'cfgPublicBaseUrl', text: '公网访问基地址（HTTPS）' }),
      publicBaseUrlInput,
      el('div', { className: 'hint', text: '填写不带 /mcp 的完整地址（如 https://mcp.example.com）；网页 AI 连接器通常要求公网 HTTPS。' })
    ),
    el('div', { className: 'setting-list' }, forceOriginRow.row)
  );

  const cloudflaredSection = el('div', { className: 'stack' },
    el('div', { id: 'cfTokenFieldWrap', className: 'field' },
      el('label', { for: 'cfgCfToken', text: 'Cloudflare Named Tunnel Token' }),
      cfTokenInput
    ),
    el('div', { className: 'setting-list' }, cfAutoDlRow.row)
  );

  const sshSection = el('div', { className: 'field' },
    el('label', { for: 'cfgSshBin', text: 'ssh 可执行文件路径（可选）' }),
    sshBinInput
  );

  const tailscaleSection = el('div', { className: 'stack' },
    el('div', { className: `banner ${tsInfo.loggedIn ? 'info' : 'warn'} banner-inline` },
      el('div', { className: 'banner-body' },
        el('strong', { text: tsInfo.loggedIn ? '已检测到本机 Tailscale：' : 'Tailscale 状态：' }),
        el('span', {
          className: tsInfo.loggedIn ? 'mono' : '',
          text: tsInfo.loggedIn
            ? `${tsInfo.publicBaseUrl}（无需买域名即可永久固定公网地址；请确认在 Tailscale 控制台已开启 Funnel）`
            : (tsInfo.installed
              ? `已安装 ${tsInfo.binPath}，但当前未登录或未连接，请先登录 Tailscale。`
              : '未检测到 tailscale CLI。安装并登录 Tailscale 后即可获得免费永久固定的 .ts.net HTTPS 地址。'),
        })
      )
    ),
    el('div', { className: 'field' },
      el('label', { for: 'cfgTailscaleBin', text: 'tailscale 可执行文件路径（可选）' }),
      tsBinInput
    )
  );

  const pubHint = el('span', { className: 'muted-sm' });
  const btnSavePubOnly = el('button', { id: 'btnSaveNetwork', className: 'btn', type: 'button', text: '仅保存', onClick: () => savePublishing(false) });
  const btnSavePubRestart = el('button', {
    id: 'btnSaveAndRestart',
    className: 'btn primary',
    type: 'button',
    text: mcpRunning ? '保存并重启 MCP' : '保存并启动 MCP',
    onClick: () => savePublishing(true),
  });

  function getPublishingSnapshot() {
    return {
      provider: selectedProvider,
      publicBaseUrl: publicBaseUrlInput.value.trim(),
      forcePublicOrigin: forceOriginRow.input.checked,
      cfToken: cfTokenInput.value.trim(),
      cfAutoDl: cfAutoDlRow.input.checked,
      sshBin: sshBinInput.value.trim(),
      tsBin: tsBinInput.value.trim(),
    };
  }

  const pubDirty = bindDirtyForm({
    controls: [publicBaseUrlInput, forceOriginRow.input, cfTokenInput, cfAutoDlRow.input, sshBinInput, tsBinInput],
    getSnapshot: getPublishingSnapshot,
    buttons: [btnSavePubOnly, btnSavePubRestart],
    hintEl: pubHint,
    cleanText: mcpRunning ? '当前公网发布配置已保存；修改后点击右侧按钮生效。' : '当前无未保存修改。',
    dirtyText: mcpRunning ? '有未保存的发布配置更改（需重启 MCP 生效）' : '有未保存的发布配置更改',
  });

  const choiceCards = new Map();
  let helperDetailsNode = null;
  function syncProviderUI() {
    for (const [id, node] of choiceCards.entries()) {
      node.classList.toggle('selected', id === selectedProvider);
    }
    publicUrlSection.hidden = selectedProvider !== 'external' && selectedProvider !== 'named';
    cloudflaredSection.hidden = !['auto', 'quick', 'named'].includes(selectedProvider);
    const cfTokenWrap = cloudflaredSection.querySelector('#cfTokenFieldWrap');
    if (cfTokenWrap) cfTokenWrap.hidden = selectedProvider !== 'named';
    sshSection.hidden = selectedProvider !== 'ssh' && selectedProvider !== 'auto';
    tailscaleSection.hidden = selectedProvider !== 'tailscale';
    if (helperDetailsNode && selectedProvider === 'external') {
      helperDetailsNode.open = true;
    }
    pubDirty.sync();
  }

  const providerGrid = el('div', { className: 'choice-grid' },
    PROVIDERS.map((p) => {
      const card = el('div', {
        className: 'choice-card',
        role: 'button',
        tabIndex: 0,
        onClick: () => { selectedProvider = p.id; syncProviderUI(); },
        onKeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectedProvider = p.id; syncProviderUI(); } },
      },
        el('div', { className: 'choice-card-title', text: p.title }),
        el('div', { className: 'choice-card-desc', text: p.desc })
      );
      choiceCards.set(p.id, card);
      return card;
    })
  );

  async function savePublishing(andRestart) {
    try {
      const res = await ctx.api('POST', '/api/config', {
        publishing: {
          provider: selectedProvider,
          publicBaseUrl: publicBaseUrlInput.value.trim(),
          forcePublicOrigin: forceOriginRow.input.checked,
          cloudflared: {
            tunnelToken: cfTokenInput.value.trim(),
            autoDownload: cfAutoDlRow.input.checked,
          },
          ssh: {
            binPath: sshBinInput.value.trim(),
          },
          tailscale: {
            binPath: tsBinInput.value.trim(),
          },
        },
      });
      ctx.toast('公网发布配置已保存', 'ok');
      if (andRestart) {
        await ctx.controlMcp(mcpRunning ? 'restart' : 'start');
      } else {
        await ctx.refresh();
        if (res.pendingMcpRestart && res.pendingMcpRestart.length) {
          ctx.toast('配置已保存，点击顶部「立即重启 MCP」即可生效。', 'warn');
        }
      }
    } catch (err) {
      ctx.toast(err.message, 'err');
    }
  }

  const pubCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '公网发布方式' }),
          createEffectBadge('restart-mcp')
        ),
        el('p', { className: 'card-desc', text: '选择网页 AI 访问本机 MCP 服务的公网方式。' })
      )
    ),
    el('div', { className: 'stack' },
      providerGrid,
      publicUrlSection,
      cloudflaredSection,
      sshSection,
      tailscaleSection
    ),
    el('div', { className: 'card-foot' },
      pubHint,
      el('div', { className: 'btn-row' }, btnSavePubOnly, btnSavePubRestart)
    )
  );

  // =========================================================================
  // Card 2: One-click Public Reachability & Isolation Probe
  // =========================================================================
  const probeContainer = el('div', null,
    el('div', { className: 'muted-sm', text: '点击右上角按钮，自动检查本地端口、公网 /health 连通性、OAuth 元数据地址及管理后台公网隔离。' })
  );
  const btnProbe = el('button', {
    id: 'btnProbePublic',
    className: 'btn primary sm',
    type: 'button',
    text: '运行连通性自检',
    onClick: async () => {
      btnProbe.disabled = true;
      btnProbe.textContent = '检测中…';
      try {
        const probeUrl = publicBaseUrlInput.value.trim() || (st.tunnel && st.tunnel.publicBaseUrl) || '';
        const report = await ctx.api('POST', '/api/publishing/probe', { url: probeUrl });
        probeContainer.replaceChildren(
          el('div', { className: 'check-list' },
            ...(report.checks || []).map((c) => el('div', { className: 'check-item' },
              el('div', { className: 'check-main' },
                el('div', { className: 'check-name', text: c.name }),
                el('div', { className: 'check-detail', text: c.detail })
              ),
              el('span', {
                className: c.status === 'PASS' ? 'pill ok' : (c.status === 'WARN' ? 'pill warn' : 'pill danger'),
                text: c.status,
              })
            ))
          )
        );
        ctx.toast(report.ok ? '公网连通与安全隔离检查全部通过' : '检测到异常项，请查看逐项说明', report.ok ? 'ok' : 'warn');
      } catch (err) {
        ctx.toast(err.message, 'err');
      } finally {
        btnProbe.disabled = false;
        btnProbe.textContent = '运行连通性自检';
      }
    },
  });

  const probeCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '公网穿透与安全隔离自检' }),
        el('p', { className: 'card-desc', text: '验证公网 HTTPS 链路、OAuth 发现地址及管理后台 404 隔离。' })
      ),
      el('div', { className: 'card-head-actions' }, btnProbe)
    ),
    probeContainer
  );

  // =========================================================================
  // Card 3: Local Listening Ports & Limits (Independent Save Footer)
  // =========================================================================
  const mcpHostInput = el('input', { id: 'cfgMcpHost', type: 'text', className: 'mono', value: cfg.mcp.host });
  const mcpPortInput = el('input', { id: 'cfgMcpPort', type: 'number', min: 0, max: 65535, value: cfg.mcp.port });
  const panelHostSelect = el('select', { id: 'cfgPanelHost' },
    ['127.0.0.1', 'localhost', '::1'].map((h) => el('option', { value: h, text: h, selected: cfg.panel.host === h ? 'selected' : null }))
  );
  const panelPortInput = el('input', { id: 'cfgPanelPort', type: 'number', min: 0, max: 65535, value: cfg.panel.port });
  const maxBodyMbInput = el('input', { id: 'cfgMaxBodyMb', type: 'number', min: 1, max: 64, value: Math.max(1, Math.round(cfg.mcp.maxBodyBytes / (1024 * 1024))) });
  const maxSessionsInput = el('input', { id: 'cfgMaxSessions', type: 'number', min: 10, max: 5000, value: cfg.mcp.maxSessions });

  const portsHint = el('span', { className: 'muted-sm' });
  const btnSavePortsOnly = el('button', { className: 'btn', type: 'button', text: '保存端口设置', onClick: () => savePorts(false) });
  const btnSavePortsRestart = mcpRunning
    ? el('button', { className: 'btn primary', type: 'button', text: '保存并重启 MCP', onClick: () => savePorts(true) })
    : null;

  bindDirtyForm({
    controls: [mcpHostInput, mcpPortInput, panelHostSelect, panelPortInput, maxBodyMbInput, maxSessionsInput],
    getSnapshot: () => ({
      mcpHost: mcpHostInput.value.trim(),
      mcpPort: Number(mcpPortInput.value),
      panelHost: panelHostSelect.value,
      panelPort: Number(panelPortInput.value),
      maxBodyMb: Number(maxBodyMbInput.value),
      maxSessions: Number(maxSessionsInput.value),
    }),
    buttons: [btnSavePortsOnly, btnSavePortsRestart],
    hintEl: portsHint,
    cleanText: '修改 MCP 端口需重启 MCP 生效；修改后台端口需重启 LocalMCP 程序生效。',
    dirtyText: '有未保存的端口或连接限制更改',
  });

  async function savePorts(andRestartMcp) {
    try {
      const res = await ctx.api('POST', '/api/config', {
        panel: {
          host: panelHostSelect.value,
          port: Number(panelPortInput.value),
        },
        mcp: {
          host: mcpHostInput.value.trim(),
          port: Number(mcpPortInput.value),
          maxBodyBytes: Math.max(1, Number(maxBodyMbInput.value) || 4) * 1024 * 1024,
          maxSessions: Number(maxSessionsInput.value) || 500,
        },
      });
      ctx.toast('端口与连接参数已保存', 'ok');
      if (andRestartMcp && mcpRunning) {
        await ctx.controlMcp('restart');
      } else {
        await ctx.refresh();
        if (res.pendingPanelRestart && res.pendingPanelRestart.length) {
          ctx.toast('后台端口已保存，请关闭并重启 LocalMCP 程序后生效。', 'warn');
        }
      }
    } catch (err) {
      ctx.toast(err.message, 'err');
    }
  }

  const portsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: '本地监听端口与连接上限' }),
          createEffectBadge('restart-mcp', 'MCP 需重启服务 · 后台需重启程序')
        ),
        el('p', { className: 'card-desc', text: '管理后台与 MCP 服务分端口独立运行；外部穿透工具只需转发 MCP 端口。后台偏好开关已统一收口到「系统与配置」。' })
      )
    ),
    el('div', { className: 'grid-2' },
      el('div', { className: 'field' },
        el('label', { for: 'cfgMcpHost', text: 'MCP 监听地址' }),
        mcpHostInput,
        el('div', { className: 'hint', text: '本机 frpc / 反代转发时保持 127.0.0.1 即可。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgMcpPort', text: 'MCP 监听端口' }),
        mcpPortInput,
        el('div', { className: 'hint', text: '默认 8766；填 0 表示自动分配随机端口。修改后需重启 MCP。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgPanelHost', text: '管理后台监听地址（仅限本机）' }),
        panelHostSelect,
        el('div', { className: 'hint', text: '安全限制：后台仅允许本机地址，不可公网暴露。修改后需重启程序。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgPanelPort', text: '管理后台端口' }),
        panelPortInput,
        el('div', { className: 'hint', text: '默认 18765，不能与 MCP 端口冲突。修改后需重启程序。' })
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgMaxBodyMb', text: '最大请求体（MB）' }),
        maxBodyMbInput
      ),
      el('div', { className: 'field' },
        el('label', { for: 'cfgMaxSessions', text: '最大并发连接数' }),
        maxSessionsInput
      )
    ),
    el('div', { className: 'card-foot' },
      portsHint,
      el('div', { className: 'btn-row' }, btnSavePortsOnly, btnSavePortsRestart)
    )
  );

  // =========================================================================
  // Card 4: Standalone FRP / Caddy / Nginx Reference Snippet Generator
  // (Pure helper tool — zero save/restart buttons, does NOT touch config.json)
  // =========================================================================
  const draft = loadFrpDraft(pubCfg.frp);
  const frpServerAddrInput = el('input', { id: 'cfgFrpServerAddr', type: 'text', className: 'mono', placeholder: 'frp.example.com', value: draft.serverAddr });
  const frpServerPortInput = el('input', { id: 'cfgFrpServerPort', type: 'number', min: 1, max: 65535, value: draft.serverPort });
  const frpProxyNameInput = el('input', { id: 'cfgFrpProxyName', type: 'text', className: 'mono', value: draft.proxyName });
  const frpProxyTypeSelect = el('select', { id: 'cfgFrpProxyType' },
    ['http', 'https', 'tcp'].map((t) => el('option', { value: t, text: t.toUpperCase(), selected: draft.proxyType === t ? 'selected' : null }))
  );
  const frpDomainInput = el('input', { id: 'cfgFrpDomain', type: 'text', className: 'mono', placeholder: 'mcp.example.com', value: draft.customDomain });
  const frpRemotePortInput = el('input', { id: 'cfgFrpRemotePort', type: 'number', min: 0, max: 65535, value: draft.remotePort });
  const snippetPre = el('pre', { className: 'code-box' });

  function getResolvedDomain() {
    const manual = (frpDomainInput.value || '').trim();
    if (manual) return manual;
    try {
      const u = new URL((publicBaseUrlInput.value || '').trim());
      if (u.hostname) return u.hostname;
    } catch (_) { /* ignore */ }
    return 'mcp.example.com';
  }

  function buildSnippetText() {
    const port = Number(mcpPortInput.value) > 0 ? Number(mcpPortInput.value) : 8766;
    const pType = frpProxyTypeSelect.value || 'http';
    const domain = getResolvedDomain();
    const serverAddr = (frpServerAddrInput.value || '').trim() || 'frp.example.com';
    const serverPort = Number(frpServerPortInput.value) || 7000;
    const proxyName = (frpProxyNameInput.value || '').trim() || 'localmcp';

    if (activeSnippetTab === 'caddy') {
      return [
        '# 服务端 Caddyfile 参考（自动申请并续期 Let\'s Encrypt HTTPS 证书）',
        '# 假设 frps 的 vhostHTTPPort = 8080（请按实际修改）',
        `${domain} {`,
        '    reverse_proxy 127.0.0.1:8080 {',
        '        header_up Host {host}',
        '        header_up X-Forwarded-Proto https',
        '    }',
        '}',
        '',
      ].join('\n');
    }

    if (activeSnippetTab === 'nginx') {
      return [
        '# 服务端 Nginx HTTPS 反向代理参考（配合 Certbot 签发证书）',
        'server {',
        '    listen 443 ssl http2;',
        `    server_name ${domain};`,
        '    ssl_certificate     /etc/letsencrypt/live/' + domain + '/fullchain.pem;',
        '    ssl_certificate_key /etc/letsencrypt/live/' + domain + '/privkey.pem;',
        '',
        '    location / {',
        '        proxy_pass http://127.0.0.1:8080; # frps vhostHTTPPort',
        '        proxy_set_header Host $host;',
        '        proxy_set_header X-Real-IP $remote_addr;',
        '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
        '        proxy_set_header X-Forwarded-Proto https;',
        '    }',
        '}',
        '',
      ].join('\n');
    }

    const lines = [
      '# 本机 frpc.toml 参考片段（复制到你自己的 frpc 配置中；LocalMCP 不运行 frpc）',
      `serverAddr = "${serverAddr}"`,
      `serverPort = ${serverPort}`,
      '',
      'auth.method = "token"',
      'auth.token = "<YOUR_FRP_AUTH_TOKEN>"',
      '',
      '[[proxies]]',
      `name = "${proxyName}"`,
      `type = "${pType}"`,
      'localIP = "127.0.0.1"',
      `localPort = ${port}`,
    ];
    if (pType === 'tcp') lines.push(`remotePort = ${Number(frpRemotePortInput.value) || 18766}`);
    else lines.push(`customDomains = ["${domain}"]`);
    return lines.join('\n') + '\n';
  }

  const tabFrpc = el('button', { className: 'subtab active', type: 'button', text: 'frpc.toml' });
  const tabCaddy = el('button', { className: 'subtab', type: 'button', text: 'Caddyfile（自动 HTTPS）' });
  const tabNginx = el('button', { className: 'subtab', type: 'button', text: 'Nginx 反代' });

  const updatePreview = () => {
    tabFrpc.classList.toggle('active', activeSnippetTab === 'frpc');
    tabCaddy.classList.toggle('active', activeSnippetTab === 'caddy');
    tabNginx.classList.toggle('active', activeSnippetTab === 'nginx');
    snippetPre.textContent = buildSnippetText();
    saveFrpDraft({
      serverAddr: frpServerAddrInput.value.trim(),
      serverPort: Number(frpServerPortInput.value) || 7000,
      proxyName: frpProxyNameInput.value.trim() || 'localmcp',
      proxyType: frpProxyTypeSelect.value || 'http',
      customDomain: frpDomainInput.value.trim(),
      remotePort: Number(frpRemotePortInput.value) || 18766,
    });
  };

  tabFrpc.addEventListener('click', () => { activeSnippetTab = 'frpc'; updatePreview(); });
  tabCaddy.addEventListener('click', () => { activeSnippetTab = 'caddy'; updatePreview(); });
  tabNginx.addEventListener('click', () => { activeSnippetTab = 'nginx'; updatePreview(); });
  [mcpPortInput, publicBaseUrlInput, frpServerAddrInput, frpServerPortInput, frpProxyNameInput, frpProxyTypeSelect, frpDomainInput, frpRemotePortInput]
    .forEach((node) => node.addEventListener('input', updatePreview));
  frpProxyTypeSelect.addEventListener('change', updatePreview);

  helperDetailsNode = el('details', { className: 'helper-details', open: selectedProvider === 'external' ? 'open' : null },
    el('summary', { className: 'helper-summary' },
      el('div', { className: 'card-head-main' },
        el('div', { className: 'title-row' },
          el('h2', { className: 'card-title', text: 'FRP / Caddy / Nginx 配置参考生成器' }),
          createEffectBadge('helper')
        ),
        el('p', { className: 'card-desc', text: '仅用来生成外部穿透或反代的参考配置，不属于 LocalMCP 系统设置，无需保存也不会影响 MCP 运行。' })
      ),
      el('span', { className: 'muted-sm', text: '展开 / 收起' })
    ),
    el('div', { className: 'helper-body stack' },
      el('div', { className: 'grid-3' },
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpServerAddr', text: 'frps 地址' }), frpServerAddrInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpServerPort', text: 'frps 端口' }), frpServerPortInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpProxyName', text: '代理名称' }), frpProxyNameInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpProxyType', text: '代理类型' }), frpProxyTypeSelect),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpDomain', text: '公网域名' }), frpDomainInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpRemotePort', text: '远程端口（TCP）' }), frpRemotePortInput)
      ),
      el('div', { className: 'stack-sm' },
        el('div', { className: 'approval-head' },
          el('div', { className: 'subtabs' }, tabFrpc, tabCaddy, tabNginx),
          el('div', { className: 'btn-row' },
            el('button', { className: 'btn sm', type: 'button', text: '复制片段', onClick: () => copyText(buildSnippetText(), ctx.toast, '已复制参考配置片段') }),
            el('button', {
              className: 'btn sm',
              type: 'button',
              text: '下载文件',
              onClick: () => {
                const nameMap = { frpc: 'frpc.localmcp.toml', caddy: 'Caddyfile.localmcp', nginx: 'nginx.localmcp.conf' };
                downloadTextFile(nameMap[activeSnippetTab] || 'config.txt', buildSnippetText());
              },
            })
          )
        ),
        snippetPre
      )
    )
  );

  syncProviderUI();
  updatePreview();
  root.replaceChildren(pubCard, probeCard, helperDetailsNode, portsCard);
}
