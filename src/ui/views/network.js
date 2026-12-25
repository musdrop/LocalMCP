// Network & Public Publishing view: ports, host, external FRP / reverse proxy,
// generic frpc.toml + Caddy/Nginx HTTPS reference templates, and one-click probe.

import { el, copyText, downloadTextFile, createSettingRow } from '../api.js';

const PROVIDERS = [
  { id: 'auto', title: 'Cloudflare Quick（默认）', desc: '零配置免费 trycloudflare.com 隧道，失败回退 SSH' },
  { id: 'tailscale', title: 'Tailscale Funnel', desc: '零成本永久固定 .ts.net HTTPS 域名（无需自有服务器）' },
  { id: 'external', title: '外部 FRP / 反向代理', desc: '由外部 frpc 或反代转发到固定端口（不托管 frpc）' },
  { id: 'named', title: 'Cloudflare Named', desc: '使用 Tunnel Token 绑定自有域名' },
  { id: 'ssh', title: 'localhost.run SSH', desc: '使用本机 ssh 建立临时公网转发' },
  { id: 'none', title: '仅本机访问', desc: '仅监听本机回环，不对外发布' },
];

export function renderNetworkView(root, ctx) {
  const cfg = ctx.status.config;
  let selectedProvider = (cfg.publishing && cfg.publishing.provider) || 'external';
  let activeSnippetTab = 'frpc'; // frpc | caddy | nginx

  // ---- Card 1: Ports & Listening ----
  const mcpHostInput = el('input', { id: 'cfgMcpHost', type: 'text', className: 'mono', value: cfg.mcp.host });
  const mcpPortInput = el('input', { id: 'cfgMcpPort', type: 'number', min: 0, max: 65535, value: cfg.mcp.port });
  const panelHostSelect = el('select', { id: 'cfgPanelHost' },
    ['127.0.0.1', 'localhost', '::1'].map((h) => el('option', { value: h, text: h, selected: cfg.panel.host === h ? 'selected' : null }))
  );
  const panelPortInput = el('input', { id: 'cfgPanelPort', type: 'number', min: 0, max: 65535, value: cfg.panel.port });
  const maxBodyMbInput = el('input', { id: 'cfgMaxBodyMb', type: 'number', min: 1, max: 64, value: Math.max(1, Math.round(cfg.mcp.maxBodyBytes / (1024 * 1024))) });
  const maxSessionsInput = el('input', { id: 'cfgMaxSessions', type: 'number', min: 10, max: 5000, value: cfg.mcp.maxSessions });

  const persistRow = createSettingRow({
    id: 'cfgPersistAdminToken',
    title: '持久化 Admin Token',
    desc: '保存到状态目录 admin-token.txt，浏览器书签打开后台免重复验证。',
    checked: cfg.panel.persistAdminToken,
  });
  const autoOpenRow = createSettingRow({
    id: 'cfgAutoOpen',
    title: 'CLI 启动时自动打开浏览器',
    desc: '等同于每次运行 CLI 默认附带 --open。',
    checked: cfg.panel.autoOpenBrowser,
  });

  const portsCard = el('section', { className: 'card' },
    el('div', { className: 'card-head' },
      el('div', { className: 'card-head-main' },
        el('h2', { className: 'card-title', text: '监听地址与端口' }),
        el('p', { className: 'card-desc', text: '控制面（面板）与数据面（MCP）物理分端口运行；外部穿透工具只需转发 MCP 端口。' })
      )
    ),
    el('div', { className: 'stack' },
      el('div', { className: 'grid-2' },
        el('div', { className: 'field' },
          el('label', { for: 'cfgMcpHost', text: 'MCP 监听地址' }),
          mcpHostInput,
          el('div', { className: 'hint', text: '本机 frpc / 反代转发时保持 127.0.0.1 即可。' })
        ),
        el('div', { className: 'field' },
          el('label', { for: 'cfgMcpPort', text: 'MCP 监听端口' }),
          mcpPortInput,
          el('div', { className: 'hint', text: '默认 8766；填 0 表示自动分配随机端口。' })
        ),
        el('div', { className: 'field' },
          el('label', { for: 'cfgPanelHost', text: '管理面板监听地址（仅回环）' }),
          panelHostSelect,
          el('div', { className: 'hint', text: '安全约束：面板仅允许回环地址。' })
        ),
        el('div', { className: 'field' },
          el('label', { for: 'cfgPanelPort', text: '管理面板端口' }),
          panelPortInput,
          el('div', { className: 'hint', text: '默认 18765，不能与 MCP 端口冲突；下次启动生效。' })
        ),
        el('div', { className: 'field' },
          el('label', { for: 'cfgMaxBodyMb', text: '最大请求体（MB）' }),
          maxBodyMbInput
        ),
        el('div', { className: 'field' },
          el('label', { for: 'cfgMaxSessions', text: '最大并发会话数' }),
          maxSessionsInput
        )
      ),
      el('div', { className: 'setting-list' }, persistRow.row, autoOpenRow.row)
    )
  );

  // ---- Card 2: Publishing Mode & Reference Templates ----
  const publicBaseUrlInput = el('input', {
    id: 'cfgPublicBaseUrl',
    type: 'url',
    className: 'mono',
    placeholder: 'https://mcp.example.com',
    value: cfg.publishing.publicBaseUrl || '',
  });
  const forceOriginRow = createSettingRow({
    id: 'cfgForcePublicOrigin',
    title: 'OAuth 强制使用公网 Origin（推荐）',
    desc: '避免 frps 或前置 Nginx 改写 Host / 漏传 X-Forwarded-Proto 导致 OAuth 发现地址错误。',
    checked: cfg.publishing.forcePublicOrigin !== false,
  });

  const frp = cfg.publishing.frp || {};
  const frpServerAddrInput = el('input', { id: 'cfgFrpServerAddr', type: 'text', className: 'mono', placeholder: 'frp.example.com', value: frp.serverAddr || '' });
  const frpServerPortInput = el('input', { id: 'cfgFrpServerPort', type: 'number', min: 1, max: 65535, value: frp.serverPort || 7000 });
  const frpProxyNameInput = el('input', { id: 'cfgFrpProxyName', type: 'text', className: 'mono', placeholder: 'localmcp', value: frp.proxyName || 'localmcp' });
  const frpProxyTypeSelect = el('select', { id: 'cfgFrpProxyType' },
    ['http', 'https', 'tcp'].map((t) => el('option', { value: t, text: t.toUpperCase(), selected: (frp.proxyType || 'http') === t ? 'selected' : null }))
  );
  const frpDomainInput = el('input', { id: 'cfgFrpDomain', type: 'text', className: 'mono', placeholder: 'mcp.example.com', value: frp.customDomain || '' });
  const frpRemotePortInput = el('input', { id: 'cfgFrpRemotePort', type: 'number', min: 0, max: 65535, value: frp.remotePort || 0 });
  const snippetPre = el('pre', { className: 'code-box', id: 'frpcTomlPreview' });

  const cfTokenInput = el('input', { id: 'cfgCfToken', type: 'password', className: 'mono', value: (cfg.publishing.cloudflared && cfg.publishing.cloudflared.tunnelToken) || '', placeholder: 'Cloudflare Named Tunnel Token' });
  const cfAutoDlRow = createSettingRow({
    id: 'cfgCfAutoDownload',
    title: '缺少 cloudflared 时自动下载',
    desc: '仅下载到状态目录 bin/，不修改系统环境。',
    checked: !(cfg.publishing.cloudflared && cfg.publishing.cloudflared.autoDownload === false),
  });
  const sshBinInput = el('input', { id: 'cfgSshBin', type: 'text', className: 'mono', value: (cfg.publishing.ssh && cfg.publishing.ssh.binPath) || '', placeholder: '留空自动查找系统 ssh' });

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
        '# 服务端 Caddyfile（推荐：自动申请并续期 Let\'s Encrypt HTTPS 证书）',
        '# 假设 frps 的 vhostHTTPPort = 8080（或修改为你的 frps HTTP 监听端口）',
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
      '# 本机 frpc.toml 参考片段（合并到你的 frpc 配置中；LocalMCP 不托管 frpc）',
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
  };

  tabFrpc.addEventListener('click', () => { activeSnippetTab = 'frpc'; updatePreview(); });
  tabCaddy.addEventListener('click', () => { activeSnippetTab = 'caddy'; updatePreview(); });
  tabNginx.addEventListener('click', () => { activeSnippetTab = 'nginx'; updatePreview(); });

  [mcpPortInput, publicBaseUrlInput, frpServerAddrInput, frpServerPortInput, frpProxyNameInput, frpProxyTypeSelect, frpDomainInput, frpRemotePortInput]
    .forEach((node) => node.addEventListener('input', updatePreview));
  frpProxyTypeSelect.addEventListener('change', updatePreview);

  const frpSection = el('div', { className: 'stack' },
    el('div', { className: 'field' },
      el('label', { for: 'cfgPublicBaseUrl', text: '公网访问基地址（HTTPS）' }),
      publicBaseUrlInput,
      el('div', { className: 'hint', text: '填写不带 /mcp 的完整地址（如 https://mcp.example.com）；网页 AI 连接器通常要求公网 HTTPS。' })
    ),
    el('div', { className: 'setting-list' }, forceOriginRow.row),
    el('div', { className: 'card-sub stack' },
      el('div', { className: 'card-head', style: null },
        el('div', { className: 'card-head-main' },
          el('h3', { className: 'card-title', text: 'FRP 与 HTTPS 反代配置参考' }),
          el('p', { className: 'card-desc', text: '以下参数仅用于实时生成参考配置片段，LocalMCP 不会自动启动 frpc。' })
        ),
        el('div', { className: 'card-head-actions' },
          el('button', { className: 'btn sm', type: 'button', text: '复制', onClick: () => copyText(buildSnippetText(), ctx.toast, '已复制配置片段') }),
          el('button', {
            className: 'btn sm',
            type: 'button',
            text: '下载',
            onClick: () => {
              const nameMap = { frpc: 'frpc.localmcp.toml', caddy: 'Caddyfile.localmcp', nginx: 'nginx.localmcp.conf' };
              downloadTextFile(nameMap[activeSnippetTab] || 'config.txt', buildSnippetText());
            },
          })
        )
      ),
      el('div', { className: 'grid-3' },
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpServerAddr', text: 'frps 地址' }), frpServerAddrInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpServerPort', text: 'frps 端口' }), frpServerPortInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpProxyName', text: '代理名称' }), frpProxyNameInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpProxyType', text: '代理类型' }), frpProxyTypeSelect),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpDomain', text: '公网域名' }), frpDomainInput),
        el('div', { className: 'field' }, el('label', { for: 'cfgFrpRemotePort', text: '远程端口（TCP）' }), frpRemotePortInput)
      ),
      el('div', { className: 'stack-sm' },
        el('div', null, el('div', { className: 'subtabs' }, tabFrpc, tabCaddy, tabNginx)),
        snippetPre
      )
    )
  );

  const cloudflaredSection = el('div', { className: 'stack' },
    el('div', { className: 'field' },
      el('label', { for: 'cfgCfToken', text: 'Cloudflare Named Tunnel Token（仅 named 模式）' }),
      cfTokenInput
    ),
    el('div', { className: 'setting-list' }, cfAutoDlRow.row)
  );

  const sshSection = el('div', { className: 'field' },
    el('label', { for: 'cfgSshBin', text: 'ssh 可执行文件路径（可选）' }),
    sshBinInput
  );

  const tsInfo = ctx.status.tailscale || {};
  const tsBinInput = el('input', {
    id: 'cfgTailscaleBin',
    type: 'text',
    className: 'mono',
    placeholder: '留空自动检测 tailscale CLI',
    value: (cfg.publishing.tailscale && cfg.publishing.tailscale.binPath) || '',
  });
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

  const choiceCards = new Map();
  function syncProviderUI() {
    for (const [id, node] of choiceCards.entries()) {
      node.classList.toggle('selected', id === selectedProvider);
    }
    frpSection.hidden = selectedProvider !== 'external' && selectedProvider !== 'named';
    cloudflaredSection.hidden = !['auto', 'quick', 'named'].includes(selectedProvider);
    sshSection.hidden = selectedProvider !== 'ssh' && selectedProvider !== 'auto';
    tailscaleSection.hidden = selectedProvider !== 'tailscale';
    updatePreview();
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

  function collectPatch() {
    return {
      panel: {
        host: panelHostSelect.value,
        port: Number(panelPortInput.value),
        persistAdminToken: persistRow.input.checked,
        autoOpenBrowser: autoOpenRow.input.checked,
      },
      mcp: {
        host: mcpHostInput.value.trim(),
        port: Number(mcpPortInput.value),
        maxBodyBytes: Math.max(1, Number(maxBodyMbInput.value) || 4) * 1024 * 1024,
        maxSessions: Number(maxSessionsInput.value) || 500,
      },
      publishing: {
        provider: selectedProvider,
        publicBaseUrl: publicBaseUrlInput.value.trim(),
        forcePublicOrigin: forceOriginRow.input.checked,
        frp: {
          serverAddr: frpServerAddrInput.value.trim(),
          serverPort: Number(frpServerPortInput.value) || 7000,
          proxyName: frpProxyNameInput.value.trim() || 'localmcp',
          proxyType: frpProxyTypeSelect.value || 'http',
          customDomain: frpDomainInput.value.trim(),
          remotePort: Number(frpRemotePortInput.value) || 0,
        },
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
    };
  }

  async function saveNetwork(andRestart) {
    try {
      const res = await ctx.api('POST', '/api/config', collectPatch());
      ctx.toast('网络与发布配置已保存', 'ok');
      if (andRestart) {
        await ctx.controlMcp(ctx.status.mcp && ctx.status.mcp.running ? 'restart' : 'start');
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
        el('h2', { className: 'card-title', text: '公网发布方式' }),
        el('p', { className: 'card-desc', text: '选择外部自建穿透、内置隧道或仅本机模式。' })
      )
    ),
    el('div', { className: 'stack' },
      providerGrid,
      frpSection,
      cloudflaredSection,
      sshSection,
      tailscaleSection
    ),
    el('div', { className: 'card-foot' },
      el('span', { className: 'muted-sm', text: '端口与公网配置变更将在启动或重启 MCP 后生效。' }),
      el('div', { className: 'btn-row' },
        el('button', { id: 'btnSaveNetwork', className: 'btn', type: 'button', text: '仅保存配置', onClick: () => saveNetwork(false) }),
        el('button', { id: 'btnSaveAndRestart', className: 'btn primary', type: 'button', text: ctx.status.mcp && ctx.status.mcp.running ? '保存并重启 MCP' : '保存并启动 MCP', onClick: () => saveNetwork(true) })
      )
    )
  );

  // ---- Card 3: One-click Public Probe ----
  const probeResults = el('div', { className: 'muted-sm', text: '点击右上角按钮，自动检查本地端口、公网 /health 连通性、OAuth 元数据 Origin 及管理面板公网隔离。' });
  const btnProbe = el('button', {
    id: 'btnProbePublic',
    className: 'btn primary sm',
    type: 'button',
    text: '运行连通性自检',
    onClick: async () => {
      btnProbe.disabled = true;
      btnProbe.textContent = '检测中…';
      try {
        const report = await ctx.api('POST', '/api/publishing/probe', { url: publicBaseUrlInput.value.trim() });
        const list = el('div', { className: 'check-list' },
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
        );
        probeResults.replaceWith(list);
        probeResults.textContent = '';
        probeCard.replaceChild(list, probeCard.lastChild);
        ctx.toast(report.ok ? '公网连通与安全隔离检查全部通过' : '检测到异常项，请查看逐项说明', report.ok ? 'ok' : 'warn');
      } catch (err) {
        ctx.toast(err.message, 'err');
      } finally {
        btnProbe.disabled = false;
        btnProbe.textContent = '运行连通性自检';
      }
    },
  });

  const probeContainer = el('div', null, probeResults);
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

  // Rewrite probe click cleanly using probeContainer
  btnProbe.onclick = null;
  const freshBtnProbe = btnProbe.cloneNode(true);
  btnProbe.replaceWith(freshBtnProbe);
  freshBtnProbe.addEventListener('click', async () => {
    freshBtnProbe.disabled = true;
    freshBtnProbe.textContent = '检测中…';
    try {
      const report = await ctx.api('POST', '/api/publishing/probe', { url: publicBaseUrlInput.value.trim() });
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
      freshBtnProbe.disabled = false;
      freshBtnProbe.textContent = '运行连通性自检';
    }
  });

  syncProviderUI();
  root.replaceChildren(portsCard, pubCard, probeCard);
}
