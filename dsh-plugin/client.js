// DeepSeek Harness Client UI plugin: Gemini Web Native For DSH (v0.3.0).
// Zero-build ESM browser module using React from DSH's browser module table and canonical --dsw-alias-* theme tokens.

window.__ModuleLoader__.load({
  id: 'localmcp-dsh-session-bridge',
  factory(require) {
    const React = require('react');
    const {
      useState,
      useEffect,
      useCallback,
      useRef,
      useContext,
      useMemo,
      cloneElement,
    } = React;
    const h = React.createElement;

    let ReactDOM = null;
    try {
      ReactDOM = require('react-dom');
    } catch (_) {
      ReactDOM = null;
    }

    const PACKAGE_NAME = 'localmcp-dsh-session-bridge';
    const REMOTE_SERVICE_NAME = 'localmcpBridge';
    const STYLE_EL_ID = 'localmcp-bridge-dock-css';
    const DOCK_VIS_STORAGE_KEY = 'localmcp-bridge:dock-open-by-session:v1';
    const MAX_STORED_SESSIONS = 200;
    const LOCALE_NS = 'geminiWebBridge';
    const GEMINI_PROVIDER_ID = 'gemini-web-cdp';

    // Mirror rpc-contract.js without importing a Host module in the browser.
    const BRIDGE_RPC_METHODS = [
      ['getState', false],
      ['getToken', false],
      ['exposeSession', true],
      ['removeSession', true],
      ['setDefaultSession', true],
      ['renameSessionAlias', true],
      ['clearExposed', false],
      ['bindSession', true],
      ['unbind', false],
      ['rotateToken', false],
      ['clearRecentCalls', false],
      ['launchCdpBrowser', false],
      ['refreshCdpModels', false],
      ['focusCdpTab', true],
      ['unbindCdpSession', true],
      ['setAuxRouting', true],
      ['syncCdpSession', true],
      ['updateSettings', true],
    ];

    const LOCALE_DICTS = {
      zh: {
        pluginTitle: 'DSH 原生 Gemini Web 会话',
        shortTitle: 'Gemini Web',
        checkingStatus: '正在检查状态…',
        initializing: '正在初始化…',
        bridgeNotReady: '桥接服务尚未就绪',
        actionFailed: '操作失败',
        renameFailed: '重命名失败',
        renamedTo: '已重命名为 {alias}',
        mcpListenFailed: 'MCP 监听失败 :{port}',
        mcpStatusOnline: '监听中 :{port} · {count} 工具',
        mcpStatusOffline: '未就绪',
        mcpStatusShort: '工具桥接 :{port} · {count} 工具',
        mcpStatusErrorShort: '桥接异常 :{port}',
        browserBusyBound: '网页生成中…',
        browserBusy: '浏览器忙碌中…',
        browserNeedsLogin: '请登录 Google / Gemini',
        browserDiverged: '对话有分叉，点击处理',
        browserBoundDefault: '已绑定网页对话',
        browserReadyModels: '{count} 个网页模型就绪',
        browserReady: '调试浏览器已就绪',
        browserDisconnected: '未连接调试浏览器',
        chipGenerating: '生成中',
        chipConnected: '已连接',
        chipConnectedLong: '浏览器已连接',
        chipLogin: '去登录',
        chipLoginLong: '去登录 Gemini',
        launchBrowser: '启动浏览器',
        openChat: '打开对话',
        refreshModels: '刷新模型',
        syncWeb: '同步网页记录',
        syncWebTip: '拉取你在 Gemini 网页端单独发的消息与回复到当前 DSH 对话',
        newWebChat: '新开网页对话',
        newWebChatTip: '断开当前网页链接，下次在 DSH 发消息时自动创建全新的 Gemini 网页对话',
        webModelCurrent: '网页当前',
        webModelsCount: '已发现 {count} 个模型 · 网页 {turns} 轮',
        notBoundDesc: '选 Gemini Web 模型发消息后自动 1:1 绑定 · 已发现 {count} 个模型',
        notBoundTitle: '当前会话尚未绑定网页对话',
        blankOnboarding: '启动独立浏览器并登录 Gemini 后即可直接发送',
        divergeAlertCompact: '检测到 DSH 与网页端对话分叉',
        divergeActionBtn: '处理分叉',
        divergeBody: 'DSH 与网页端同时产生了新对话，请选择合并方式：',
        divergeBodyCounts: 'DSH 与网页端同时产生了新对话（DSH +{dsh} 轮 · 网页 +{web} 轮），请选择合并方式：',
        divergeMerge: '合并同步',
        divergePullOnly: '仅拉取网页',
        divergeRebindFresh: '以 DSH 为准（新开对话）',
        pendingImages: '已排队 {count} 张图片，本轮回复结束后将自动上传至网页',
        tabChat: '对话',
        tabChatDiverged: '对话 · 分叉',
        tabSessions: '会话',
        tabSessionsCount: '会话 ({count})',
        tabSettings: '设置',
        openPluginSettings: '设置 ↗',
        openModelsPluginSettings: '插件设置 ↗',
        hideInlineSettings: '收起设置',
        expandDetails: '展开详情',
        collapseDetails: '收起详情',
        hideDock: '隐藏面板',
        headerOpenLabel: '打开 {title} 面板',
        headerHideLabel: '隐藏 {title} 面板',
        headerBoundStatus: '已绑定网页对话',
        headerExposedStatus: '当前会话已接入工具桥接',
        headerNeedsLoginStatus: '等待登录 Gemini',
        headerDivergedStatus: '对话有分叉',
        headerBusyStatus: '网页生成中',
        activeSessionsTitle: '活跃会话（{count}）',
        configSessionsTitle: '已接入工具桥接的会话（{count}）',
        configSessionsDesc: '点击别名可原地改名，多会话共用连接器时通过 dsh_session 路由。对话内的同步、打开网页标签与分叉处理可在对话右上角按钮一键展开。',
        clearAll: '清空全部',
        confirmClear: '确认清空？',
        refresh: '刷新',
        exposeCurrentSession: '接入当前会话',
        exposedCurrentNotice: '已接入当前会话',
        badgeCurrent: '当前',
        badgeDefault: '默认',
        badgeRemote: '远程:{host}',
        setAsDefault: '设为默认',
        setDefaultNotice: '已将 {alias} 设为默认会话',
        remove: '移出',
        removeNotice: '已移出 {alias}',
        clearExposedNotice: '已清空活跃会话',
        save: '保存',
        cancel: '取消',
        editAliasLabel: '编辑会话别名 {alias}',
        editAliasPlaceholder: '输入别名，回车保存',
        editAliasHint: '点击修改别名',
        unknownCwd: '(未知目录)',
        toolCount: '{count} 工具',
        emptySessions: '暂无已接入会话。在任意会话中使用 Gemini Web 模型发消息，或运行 /gemini bind 后会自动出现在这里。',
        recentCallsTitle: '近期工具调用',
        clearCalls: '清空',
        clearCallsNotice: '已清空记录',
        callRunning: '执行中…',
        justNow: '刚刚活跃',
        minutesAgo: '{count}分钟前',
        syncPulled: '已拉取 {count} 轮网页对话',
        syncDiverged: '检测到两端分叉，请选择处理方式',
        syncUpToDate: '两端对话已是最新',
        modelsSynced: '已同步 {count} 个网页模型至 DSH 模型选择器',
        modelsNone: '未检测到网页模型，请确认已在浏览器登录 Gemini',
        launchNeedsLogin: '浏览器已打开，请在窗口中登录 Google / Gemini',
        launchAlreadyRunning: '已切到独立调试浏览器',
        launchReady: '独立调试浏览器已就绪',
        focusSuccess: '已切到对应网页对话',
        focusMissing: '当前会话尚未绑定网页对话',
        unbindDone: '已断开绑定，下次发消息将新开网页对话',
        settingsSaved: '配置已保存并生效',
        settingsSavedRestart: '配置已保存，插件正在应用新端口…',
        auxUpdatedAuto: '后台任务：自动选其他 API 模型',
        auxUpdatedModel: '后台任务：已切换为指定模型',
        auxUpdatedModelTarget: '后台任务已锁定：{provider} / {model}',
        auxUpdatedTab: '后台任务：独立临时网页标签页',
        auxUpdatedOff: '后台任务：已关闭分流',
        copyUrl: '复制地址',
        copyToken: '复制 Token',
        rotate: '轮换',
        confirmRotate: '确认轮换？',
        copiedUrl: '已复制桥接 MCP 地址',
        copiedToken: '已复制 Bearer Token',
        copyFailed: '复制失败',
        copyTokenFailed: '复制 Token 失败',
        rotatedToken: '已轮换 Token，请同步更新公网网关上游配置',
        bridgeConnectorHint: '通过公网渠道以 LocalMCP 名称接入 Gemini 连接器即可调用本机工具',
        auxTitle: '后台任务分流',
        auxDesc: '处理标题、Timeline、摘要等请求；与 DSH 设置 → 模型 → 辅助模型协同工作。',
        auxAria: '后台任务分流策略',
        auxModelAria: '指定后台任务模型',
        auxAutoTarget: '自动 ({target})',
        auxAuto: '自动选其他 API 模型',
        auxModelOption: '指定模型…',
        auxTab: '独立临时网页标签页',
        auxOff: '关闭（安静跳过）',
        mcpTitle: '会话工具桥接 MCP',
        advancedTitle: '高级设置',
        advancedDesc: '仅在自定义调试端口、MCP 监听端口、连接器名称或浏览器路径时修改。',
        advCdpUrl: 'CDP 调试地址',
        advCdpUrlHint: '留空使用插件默认地址',
        advMentionName: '连接器 @ 名称',
        advMentionNameHint: '例如 LocalMCP',
        advPort: 'MCP 监听端口',
        advPortLocked: '当前运行环境不支持在线修改端口',
        advChromeBin: 'Chrome 可执行路径',
        advChromeBinHint: '留空自动探测系统 Chrome',
        advProfileDir: '浏览器配置目录',
        advProfileDirHint: '留空使用独立默认配置目录',
        advSave: '保存高级设置',
        modelsCardDescConnected: '已连接调试浏览器 · {count} 个网页模型可用',
        modelsCardDescConnectedCurrent: '已连接调试浏览器 · {count} 个网页模型可用（网页当前：{current}）',
        modelsCardDescNoModels: '已连接调试浏览器 · 点击「刷新模型」获取网页端模型列表',
        modelsCardDescNeedsLogin: '调试浏览器已启动，请在窗口中完成 Google / Gemini 登录',
        modelsCardDescDisconnected: '启动独立调试浏览器登录 Gemini 后，即可在模型选择器中直接使用 Gemini Web',
        configCard1Title: '调试浏览器与网页模型',
        configCard1DescConnected: '独立调试浏览器已连接（{url}），已发现 {count} 个网页模型。可直接在 DSH 模型选择器中选择 Gemini Web 开始对话。',
        configCard1DescNoModels: '独立调试浏览器已连接（{url}）。点击右侧「刷新模型」同步网页端可用模型，或直接选择 Gemini Web (跟随网页)。',
        configCard1DescNeedsLogin: '独立调试浏览器已启动，请在浏览器窗口中登录 Google / Gemini 账号，登录完成后点击「刷新模型」。',
        configCard1DescDisconnected: '首次使用请先启动独立调试浏览器并登录 Gemini，之后在任意会话中选择 Gemini Web 模型即可原生对话。',
        configCard2Title: '后台任务分流与工具桥接 MCP',
        configCard2Desc: '聊天与上下文同步仅需本机 Chrome；只有让 Gemini 网页端调用本机 DSH 工具时才需要发布下方 MCP 凭据。',
        badgeChecking: '检查中…',
        badgeConnectedModels: '已连接 · {count} 模型',
        badgeConnected: '已连接',
        badgeNeedsLogin: '等待登录',
        badgeBusy: '生成中',
        badgeDisconnected: '未连接',
        activationTitle: '已启用 Gemini Web Native',
        activationDesc: '启动独立调试浏览器登录 Gemini 并刷新模型，即可在模型选择器直接选用 Gemini Web。',
        activationOpenSettings: '打开设置',
        activationDismiss: '知道了',
        dockRegionAria: 'DSH 原生 Gemini Web 会话面板',
        tabListAria: 'Gemini Web 会话面板标签',
        configPageAria: 'DSH 原生 Gemini Web 会话设置',
        modelsFooterAria: 'Gemini Web 模型设置',
        launchTooltip: '启动独立无弹窗调试浏览器',
        connectedTooltip: '调试浏览器已连接，点击检查或唤起',
      },
      en: {
        pluginTitle: 'Gemini Web Native For DSH',
        shortTitle: 'Gemini Web',
        checkingStatus: 'Checking status…',
        initializing: 'Initializing…',
        bridgeNotReady: 'Bridge service is not ready',
        actionFailed: 'Action failed',
        renameFailed: 'Rename failed',
        renamedTo: 'Renamed to {alias}',
        mcpListenFailed: 'MCP listen failed :{port}',
        mcpStatusOnline: 'Listening :{port} · {count} tools',
        mcpStatusOffline: 'Not ready',
        mcpStatusShort: 'Tool bridge :{port} · {count} tools',
        mcpStatusErrorShort: 'Bridge error :{port}',
        browserBusyBound: 'Generating on web…',
        browserBusy: 'Browser busy…',
        browserNeedsLogin: 'Sign in to Google / Gemini',
        browserDiverged: 'Conversation diverged — click to resolve',
        browserBoundDefault: 'Bound to web chat',
        browserReadyModels: '{count} web model(s) ready',
        browserReady: 'Debug browser ready',
        browserDisconnected: 'Debug browser disconnected',
        chipGenerating: 'Generating',
        chipConnected: 'Connected',
        chipConnectedLong: 'Browser connected',
        chipLogin: 'Sign in',
        chipLoginLong: 'Sign in to Gemini',
        launchBrowser: 'Launch browser',
        openChat: 'Open chat',
        refreshModels: 'Refresh models',
        syncWeb: 'Sync web chat',
        syncWebTip: 'Pull messages and replies created directly in Gemini Web into this DSH session',
        newWebChat: 'New web chat',
        newWebChatTip: 'Unbind this web chat; the next DSH message starts a fresh Gemini Web conversation',
        webModelCurrent: 'Web current',
        webModelsCount: '{count} models discovered · {turns} web turns',
        notBoundDesc: 'Select a Gemini Web model and send to bind 1:1 · {count} models discovered',
        notBoundTitle: 'Not bound to a web chat yet',
        blankOnboarding: 'Launch the dedicated browser and sign in to Gemini to start chatting',
        divergeAlertCompact: 'Conversation diverged between DSH and web',
        divergeActionBtn: 'Resolve',
        divergeBody: 'Both DSH and Gemini Web have new turns. Choose how to resolve:',
        divergeBodyCounts: 'Both DSH and Gemini Web have new turns (DSH +{dsh} · Web +{web}). Choose how to resolve:',
        divergeMerge: 'Merge sync',
        divergePullOnly: 'Pull web only',
        divergeRebindFresh: 'Keep DSH (new chat)',
        pendingImages: '{count} image(s) queued — will upload to web after this reply finishes',
        tabChat: 'Chat',
        tabChatDiverged: 'Chat · Diverged',
        tabSessions: 'Sessions',
        tabSessionsCount: 'Sessions ({count})',
        tabSettings: 'Settings',
        openPluginSettings: 'Settings ↗',
        openModelsPluginSettings: 'Plugin settings ↗',
        hideInlineSettings: 'Hide settings',
        expandDetails: 'Expand details',
        collapseDetails: 'Collapse details',
        hideDock: 'Hide panel',
        headerOpenLabel: 'Open {title} panel',
        headerHideLabel: 'Hide {title} panel',
        headerBoundStatus: 'Bound to web chat',
        headerExposedStatus: 'Session bridged for tools',
        headerNeedsLoginStatus: 'Waiting for Gemini sign-in',
        headerDivergedStatus: 'Conversation diverged',
        headerBusyStatus: 'Web generating',
        activeSessionsTitle: 'Active sessions ({count})',
        configSessionsTitle: 'Bridged sessions ({count})',
        configSessionsDesc: 'Click an alias to rename it inline. Use dsh_session to route calls when sharing one connector. Sync, focus, and divergence controls live in the conversation header toggle.',
        clearAll: 'Clear all',
        confirmClear: 'Confirm clear?',
        refresh: 'Refresh',
        exposeCurrentSession: 'Bridge current session',
        exposedCurrentNotice: 'Current session added to tool bridge',
        badgeCurrent: 'Current',
        badgeDefault: 'Default',
        badgeRemote: 'Remote:{host}',
        setAsDefault: 'Set default',
        setDefaultNotice: 'Set {alias} as default session',
        remove: 'Remove',
        removeNotice: 'Removed {alias}',
        clearExposedNotice: 'Cleared active sessions',
        save: 'Save',
        cancel: 'Cancel',
        editAliasLabel: 'Edit session alias {alias}',
        editAliasPlaceholder: 'Enter alias and press Enter',
        editAliasHint: 'Click to rename alias',
        unknownCwd: '(unknown directory)',
        toolCount: '{count} tools',
        emptySessions: 'No bridged sessions yet. Send a message with a Gemini Web model or run /gemini bind to add one.',
        recentCallsTitle: 'Recent tool calls',
        clearCalls: 'Clear',
        clearCallsNotice: 'Cleared recent calls',
        callRunning: 'Running…',
        justNow: 'Just now',
        minutesAgo: '{count}m ago',
        syncPulled: 'Pulled {count} web turn(s)',
        syncDiverged: 'Conversation diverged — choose how to resolve',
        syncUpToDate: 'Already up to date',
        modelsSynced: 'Synced {count} web model(s) to DSH model selector',
        modelsNone: 'No web models detected — sign in to Gemini in Chrome first',
        launchNeedsLogin: 'Browser opened — sign in to Google / Gemini in the window',
        launchAlreadyRunning: 'Switched to dedicated debug browser',
        launchReady: 'Dedicated debug browser is ready',
        focusSuccess: 'Switched to bound web chat',
        focusMissing: 'This session is not bound to a web chat yet',
        unbindDone: 'Unbound — the next message will open a new web chat',
        settingsSaved: 'Settings saved and applied',
        settingsSavedRestart: 'Settings saved — applying new port…',
        auxUpdatedAuto: 'Auxiliary tasks: auto API model',
        auxUpdatedModel: 'Auxiliary tasks: selected model',
        auxUpdatedModelTarget: 'Auxiliary tasks set to {provider} / {model}',
        auxUpdatedTab: 'Auxiliary tasks: temporary web tab',
        auxUpdatedOff: 'Auxiliary tasks: disabled',
        copyUrl: 'Copy URL',
        copyToken: 'Copy token',
        rotate: 'Rotate',
        confirmRotate: 'Confirm rotate?',
        copiedUrl: 'Copied bridge MCP URL',
        copiedToken: 'Copied Bearer token',
        copyFailed: 'Copy failed',
        copyTokenFailed: 'Failed to copy token',
        rotatedToken: 'Token rotated — update your public gateway upstream config',
        bridgeConnectorHint: 'Expose via HTTPS and add to Gemini Connectors as LocalMCP to call session tools',
        auxTitle: 'Auxiliary task routing',
        auxDesc: 'Handles title, Timeline, and summary calls alongside DSH Settings → Models → Auxiliary models.',
        auxAria: 'Auxiliary task routing policy',
        auxModelAria: 'Auxiliary task model',
        auxAutoTarget: 'Auto ({target})',
        auxAuto: 'Auto-select another API model',
        auxModelOption: 'Specific model…',
        auxTab: 'Temporary web tab',
        auxOff: 'Off (skip quietly)',
        mcpTitle: 'Session Tool Bridge MCP',
        advancedTitle: 'Advanced settings',
        advancedDesc: 'Only change these when customizing debug port, MCP port, connector mention name, or Chrome paths.',
        advCdpUrl: 'CDP endpoint URL',
        advCdpUrlHint: 'Leave empty for default',
        advMentionName: 'Connector @ mention',
        advMentionNameHint: 'e.g. LocalMCP',
        advPort: 'MCP listen port',
        advPortLocked: 'Port cannot be changed live in this runtime',
        advChromeBin: 'Chrome executable path',
        advChromeBinHint: 'Leave empty to auto-detect',
        advProfileDir: 'Chrome profile directory',
        advProfileDirHint: 'Leave empty for isolated default profile',
        advSave: 'Save settings',
        modelsCardDescConnected: 'Debug browser connected · {count} web model(s) available',
        modelsCardDescConnectedCurrent: 'Debug browser connected · {count} web model(s) available (web current: {current})',
        modelsCardDescNoModels: 'Debug browser connected · click Refresh models to fetch web models',
        modelsCardDescNeedsLogin: 'Debug browser launched — sign in to Google / Gemini in the window',
        modelsCardDescDisconnected: 'Launch the dedicated debug browser and sign in to use Gemini Web directly from the model selector',
        configCard1Title: 'Debug browser & web models',
        configCard1DescConnected: 'Dedicated debug browser connected ({url}) with {count} web model(s). Select Gemini Web directly in the DSH model selector.',
        configCard1DescNoModels: 'Dedicated debug browser connected ({url}). Click Refresh models to sync web models, or pick Gemini Web (follow web).',
        configCard1DescNeedsLogin: 'Dedicated debug browser launched. Sign in to Google / Gemini in the window, then click Refresh models.',
        configCard1DescDisconnected: 'Launch the dedicated debug browser and sign in to Gemini first, then pick any Gemini Web model in a session.',
        configCard2Title: 'Auxiliary routing & Tool Bridge MCP',
        configCard2Desc: 'Chat and context sync only require local Chrome. Publish the MCP credentials below only when letting Gemini Web invoke local DSH tools.',
        badgeChecking: 'Checking…',
        badgeConnectedModels: 'Connected · {count} models',
        badgeConnected: 'Connected',
        badgeNeedsLogin: 'Sign in required',
        badgeBusy: 'Generating',
        badgeDisconnected: 'Disconnected',
        activationTitle: 'Gemini Web Native enabled',
        activationDesc: 'Launch the dedicated debug browser, sign in to Gemini, and refresh models to use Gemini Web right from the model selector.',
        activationOpenSettings: 'Open settings',
        activationDismiss: 'Got it',
        dockRegionAria: 'Gemini Web Native panel',
        tabListAria: 'Gemini Web panel tabs',
        configPageAria: 'Gemini Web Native settings',
        modelsFooterAria: 'Gemini Web model settings',
        launchTooltip: 'Launch dedicated debug browser window',
        connectedTooltip: 'Debug browser connected — click to focus',
      },
    };

    function formatTemplate(str, vars) {
      if (!vars) return str;
      return String(str).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : ''));
    }

    function detectFallbackLang() {
      try {
        const nav = (typeof navigator !== 'undefined' && navigator) ? navigator : null;
        const lang = (nav && (nav.language || (Array.isArray(nav.languages) && nav.languages[0]))) || 'en';
        return String(lang).toLowerCase().startsWith('zh') ? 'zh' : 'en';
      } catch (_) {
        return 'en';
      }
    }

    const PortalContext = React.createContext(null);

    let tooltipSeq = 0;
    function nextTooltipId() {
      tooltipSeq += 1;
      return `lmcp-tt-${tooltipSeq}`;
    }

    function DshTooltip({ label, delayMs = 450, side = 'bottom', children }) {
      const useDocPortal = useContext(PortalContext);
      const Portal = typeof useDocPortal === 'function' ? useDocPortal() : null;
      const [open, setOpen] = useState(false);
      const [pos, setPos] = useState(null);
      const anchorRef = useRef(null);
      const bubbleRef = useRef(null);
      const timerRef = useRef(null);
      const idRef = useRef('');
      if (!idRef.current) idRef.current = nextTooltipId();

      const cancel = useCallback(() => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
      }, []);

      const hide = useCallback(() => {
        cancel();
        setOpen(false);
        setPos(null);
      }, [cancel]);

      useEffect(() => cancel, [cancel]);

      const computeAnchor = useCallback(() => {
        if (!anchorRef.current || typeof anchorRef.current.getBoundingClientRect !== 'function') return null;
        const r = anchorRef.current.getBoundingClientRect();
        const top = side === 'top' ? r.top - 8 : r.bottom + 8;
        return {
          left: r.left + r.width / 2,
          top,
          anchorTop: r.top,
          anchorBottom: r.bottom,
          side,
        };
      }, [side]);

      const showNow = useCallback(() => {
        const next = computeAnchor();
        if (!next) return;
        setPos(next);
        setOpen(true);
      }, [computeAnchor]);

      const scheduleShow = useCallback(() => {
        cancel();
        if (delayMs <= 0) showNow();
        else timerRef.current = setTimeout(() => { timerRef.current = null; showNow(); }, delayMs);
      }, [cancel, delayMs, showNow]);

      useEffect(() => {
        if (!open) return undefined;
        const onKeyDown = (e) => {
          if (e && e.key === 'Escape') hide();
        };
        if (typeof window !== 'undefined') window.addEventListener('keydown', onKeyDown, true);
        return () => {
          if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeyDown, true);
        };
      }, [open, hide]);

      useEffect(() => {
        if (!open || !pos || !bubbleRef.current || typeof bubbleRef.current.getBoundingClientRect !== 'function') return;
        const el = bubbleRef.current;
        const rect = el.getBoundingClientRect();
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
        const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
        const margin = 12;
        const halfW = rect.width / 2;
        const clampedLeft = Math.max(margin + halfW, Math.min(vw - margin - halfW, pos.left));

        let finalTop;
        if (pos.side === 'top') {
          const candidateTop = pos.anchorTop - 8 - rect.height;
          if (candidateTop < margin && pos.anchorBottom + 8 + rect.height <= vh - margin) {
            finalTop = pos.anchorBottom + 8;
          } else {
            finalTop = Math.max(margin, Math.min(vh - margin - rect.height, candidateTop));
          }
        } else {
          const candidateBottom = pos.anchorBottom + 8;
          if (candidateBottom + rect.height > vh - margin && pos.anchorTop - 8 - rect.height >= margin) {
            finalTop = pos.anchorTop - 8 - rect.height;
          } else {
            finalTop = Math.max(margin, Math.min(vh - margin - rect.height, candidateBottom));
          }
        }

        el.style.left = `${clampedLeft}px`;
        el.style.top = `${finalTop}px`;
        el.style.visibility = 'visible';
      }, [open, pos, label]);

      const childProps = (children && children.props) || {};
      const describedBy = open && label
        ? [childProps['aria-describedby'], idRef.current].filter(Boolean).join(' ')
        : childProps['aria-describedby'];

      const trigger = cloneElement(children, {
        ref: (node) => {
          anchorRef.current = node;
          const origRef = childProps.ref;
          if (typeof origRef === 'function') origRef(node);
          else if (origRef && typeof origRef === 'object') origRef.current = node;
        },
        'aria-describedby': describedBy,
        onMouseEnter: (e) => {
          if (childProps.onMouseEnter) childProps.onMouseEnter(e);
          scheduleShow();
        },
        onMouseLeave: (e) => {
          if (childProps.onMouseLeave) childProps.onMouseLeave(e);
          hide();
        },
        onPointerEnter: (e) => {
          if (childProps.onPointerEnter) childProps.onPointerEnter(e);
          if (e && e.pointerType === 'touch') return;
          scheduleShow();
        },
        onPointerLeave: (e) => {
          if (childProps.onPointerLeave) childProps.onPointerLeave(e);
          hide();
        },
        onFocus: (e) => {
          if (childProps.onFocus) childProps.onFocus(e);
          showNow();
        },
        onBlur: (e) => {
          if (childProps.onBlur) childProps.onBlur(e);
          hide();
        },
        onClick: (e) => {
          if (childProps.onClick) childProps.onClick(e);
          hide();
        },
        onKeyDown: (e) => {
          if (childProps.onKeyDown) childProps.onKeyDown(e);
          if (e && e.key === 'Escape') hide();
        },
      });

      const bubble = open && pos && label
        ? h('span', {
            id: idRef.current,
            ref: bubbleRef,
            className: 'lmcp-tooltip-bubble',
            role: 'tooltip',
            style: { left: `${pos.left}px`, top: `${pos.top}px`, visibility: 'hidden' },
          }, label)
        : null;

      let portalNode = null;
      if (bubble) {
        if (Portal) {
          portalNode = h(Portal, null, bubble);
        } else if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
          portalNode = ReactDOM.createPortal(bubble, document.body);
        } else {
          portalNode = bubble;
        }
      }

      return h(React.Fragment, null, trigger, portalNode);
    }

    const dockVisListeners = new Set();
    const dockExpandOnOpen = new Set();
    const dockTabOnOpen = new Map();

    function readDockVisMap() {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return {};
        const raw = window.localStorage.getItem(DOCK_VIS_STORAGE_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
      } catch (_) {
        return {};
      }
    }
    function writeDockVisMap(map) {
      try {
        if (typeof window === 'undefined' || !window.localStorage) return;
        const entries = Object.entries(map);
        const trimmed = entries.length > MAX_STORED_SESSIONS
          ? Object.fromEntries(entries.slice(entries.length - MAX_STORED_SESSIONS))
          : map;
        window.localStorage.setItem(DOCK_VIS_STORAGE_KEY, JSON.stringify(trimmed));
      } catch (_) { /* ignore quota / private mode */ }
    }
    function getDockOpen(sessionId) {
      if (!sessionId) return false;
      const map = readDockVisMap();
      return map[sessionId] === true;
    }
    function setDockOpen(sessionId, open, opts = null) {
      if (!sessionId) return;
      const map = readDockVisMap();
      delete map[sessionId];
      if (open) {
        map[sessionId] = true;
        if (opts && opts.expand) dockExpandOnOpen.add(sessionId);
        if (opts && opts.tab) dockTabOnOpen.set(sessionId, String(opts.tab));
      } else {
        dockExpandOnOpen.delete(sessionId);
        dockTabOnOpen.delete(sessionId);
      }
      writeDockVisMap(map);
      for (const fn of dockVisListeners) {
        try { fn(sessionId, Boolean(open), Boolean(opts && opts.expand), (opts && opts.tab) || null); } catch (_) {}
      }
    }
    function consumeDockExpandOnOpen(sessionId) {
      if (!sessionId || !dockExpandOnOpen.has(sessionId)) return false;
      dockExpandOnOpen.delete(sessionId);
      return true;
    }
    function consumeDockTabOnOpen(sessionId) {
      if (!sessionId || !dockTabOnOpen.has(sessionId)) return null;
      const tab = dockTabOnOpen.get(sessionId);
      dockTabOnOpen.delete(sessionId);
      return tab;
    }
    function useDockOpen(sessionId) {
      const [open, setOpen] = useState(() => getDockOpen(sessionId));
      useEffect(() => {
        setOpen(getDockOpen(sessionId));
        const onChange = (changedId, nextVal) => {
          if (!changedId || changedId === sessionId) {
            setOpen(changedId === sessionId ? Boolean(nextVal) : getDockOpen(sessionId));
          }
        };
        const onStorage = (e) => {
          if (e && e.key === DOCK_VIS_STORAGE_KEY) {
            setOpen(getDockOpen(sessionId));
          }
        };
        dockVisListeners.add(onChange);
        if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
        return () => {
          dockVisListeners.delete(onChange);
          if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
        };
      }, [sessionId]);
      const setForSession = useCallback((next, opts = null) => {
        if (!sessionId) return;
        const val = typeof next === 'function' ? next(getDockOpen(sessionId)) : Boolean(next);
        setDockOpen(sessionId, val, opts);
      }, [sessionId]);
      return [open, setForSession];
    }

    function renderGeminiSparkleIcon() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': true,
      },
        h('path', {
          d: 'M8 1.5C8.55 5.15 10.85 7.45 14.5 8C10.85 8.55 8.55 10.85 8 14.5C7.45 10.85 5.15 8.55 1.5 8C5.15 7.45 7.45 5.15 8 1.5Z',
          fill: 'currentColor',
        })
      );
    }

    function renderChevronIcon(expanded) {
      return h('svg', {
        className: `lmcp-chevron-svg${expanded ? ' is-open' : ''}`,
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        fill: 'none',
        'aria-hidden': true,
      },
        h('path', {
          d: 'M4.5 6.25L8 9.75L11.5 6.25',
          stroke: 'currentColor',
          strokeWidth: '1.5',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })
      );
    }

    function strictCodec(typeSymbol, parse) {
      const schema = { parse };
      return { mode: 'strict', typeSymbol, create: () => schema };
    }
    function parseJsonObject(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('Expected JSON object');
      }
      return value;
    }
    function makeUnary(method, hasRequest) {
      return {
        id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
        service: REMOTE_SERVICE_NAME,
        namespace: REMOTE_SERVICE_NAME,
        method,
        invocation: { kind: 'direct' },
        parameters: hasRequest
          ? [{ name: 'request', wire: 'request', source: 'json', codec: strictCodec(`${PACKAGE_NAME}#${method}Request`, parseJsonObject) }]
          : [],
        result: strictCodec(`${PACKAGE_NAME}#${method}Result`, parseJsonObject),
      };
    }

    const DESCRIPTORS = BRIDGE_RPC_METHODS.map(([method, hasRequest]) => makeUnary(method, hasRequest));

    function unwrapRemote(res) {
      if (res && typeof res === 'object' && 'ok' in res) {
        if (!res.ok) throw new Error((res.error && res.error.message) || 'Remote call failed');
        return res.value;
      }
      return res;
    }

    function readFace(ctx) {
      const face = ctx.get?.(`remote:${REMOTE_SERVICE_NAME}`) ?? ctx.get?.(`remote.${REMOTE_SERVICE_NAME}`);
      return face && typeof face.getState === 'function' ? face : null;
    }

    async function copyToClipboard(text) {
      const str = String(text || '');
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(str);
        return;
      }
      if (typeof document === 'undefined' || !document.body) {
        throw new Error('Clipboard unavailable');
      }
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      try {
        ta.focus();
        ta.select();
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy');
        if (!ok) throw new Error('Copy command failed');
      } finally {
        ta.remove();
      }
    }

    function pad2(n) {
      return n < 10 ? `0${n}` : String(n);
    }

    function formatLastActive(ts, t) {
      if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
      const now = Date.now();
      const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
      if (diffSec < 60) return t('justNow');
      if (diffSec < 3600) return t('minutesAgo', { count: Math.floor(diffSec / 60) });
      const d = new Date(ts);
      const cur = new Date(now);
      const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) {
        return hhmm;
      }
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
    }

    function isGeminiModelSelected(props) {
      try {
        if (!props || typeof props.useProjection !== 'function') return false;
        const ms = props.useProjection('modelSelection');
        if (!ms || typeof ms !== 'object') return false;
        return (
          Boolean(ms.next && ms.next.provider === GEMINI_PROVIDER_ID)
          || Boolean(ms.current && ms.current.provider === GEMINI_PROVIDER_ID)
        );
      } catch (_) {
        return false;
      }
    }

    function useIsBlankSession(props) {
      try {
        if (!props || typeof props.useSession !== 'function') return false;
        return Boolean(props.useSession((s) => Boolean(s && s.blank)));
      } catch (_) {
        return false;
      }
    }

    function formatCdpFeedback(res, t, fallbackMsg) {
      const action = res && res.cdpAction && typeof res.cdpAction === 'object' ? res.cdpAction : null;
      const cdp = res && res.cdp && typeof res.cdp === 'object' ? res.cdp : null;
      if (!action) {
        return fallbackMsg ? { msg: fallbackMsg, tone: 'info' } : null;
      }
      switch (action.kind) {
        case 'sync': {
          if (action.ok === false) {
            return { msg: action.message || t('actionFailed'), tone: 'err' };
          }
          if (action.status === 'rebound_fresh') {
            return { msg: t('unbindDone'), tone: 'info' };
          }
          if (action.diverged) {
            return { msg: t('syncDiverged'), tone: 'warn' };
          }
          const pulled = Number(action.pulledCount || 0);
          if (pulled > 0) {
            return { msg: t('syncPulled', { count: pulled }), tone: 'info' };
          }
          return { msg: t('syncUpToDate'), tone: 'info' };
        }
        case 'refreshModels': {
          const count = Number(action.modelCount || 0);
          if (count > 0) {
            return { msg: t('modelsSynced', { count }), tone: 'info' };
          }
          return { msg: t('modelsNone'), tone: 'warn' };
        }
        case 'launch': {
          if (cdp && cdp.browserStatus === 'needs_login') {
            return { msg: t('launchNeedsLogin'), tone: 'warn' };
          }
          if (action.alreadyRunning) {
            return { msg: t('launchAlreadyRunning'), tone: 'info' };
          }
          return { msg: t('launchReady'), tone: 'info' };
        }
        case 'focusTab': {
          if (action.focused) {
            return { msg: t('focusSuccess'), tone: 'info' };
          }
          return { msg: t('focusMissing'), tone: 'warn' };
        }
        case 'updateSettings': {
          if (action.restartPending) {
            return { msg: t('settingsSavedRestart'), tone: 'info' };
          }
          return { msg: t('settingsSaved'), tone: 'info' };
        }
        case 'unbind':
          return { msg: t('unbindDone'), tone: 'info' };
        default:
          return fallbackMsg ? { msg: fallbackMsg, tone: 'info' } : null;
      }
    }

    // Strict 14 canonical DSH theme tokens only:
    // --dsw-alias-bg-base, --dsw-alias-bg-layer-1, --dsw-alias-bg-layer-2, --dsw-alias-bg-overlay,
    // --dsw-alias-border-l1, --dsw-alias-border-l2, --dsw-alias-brand-primary,
    // --dsw-alias-label-primary, --dsw-alias-label-secondary,
    // --dsw-alias-state-error-primary, --dsw-alias-state-idle-primary,
    // --dsw-alias-state-success-primary, --dsw-alias-state-warn-primary,
    // --dsw-specific-sidebar-fill.
    const WIDGET_CSS = `
.lmcp-dock-wrap {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 780px) - 4 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto;
  padding: 0;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
}
.lmcp-dock-wrap *, .lmcp-config-page *, .lmcp-models-footer-wrap *, .lmcp-activation-card * {
  box-sizing: border-box;
}
.lmcp-dock-card {
  position: relative;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: 0 2px 10px color-mix(in srgb, var(--dsw-alias-bg-base) 28%, transparent);
  overflow: hidden;
}
.lmcp-dock-card.warn-strip {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, var(--dsw-alias-bg-layer-1));
}
.lmcp-dock-bar {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding: 4px 6px 4px 6px;
}
.lmcp-dock-toggle-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
  min-height: 28px;
  padding: 2px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-family: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease;
}
@media (hover: hover) {
  .lmcp-dock-toggle-btn:hover {
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent);
  }
}
.lmcp-dock-toggle-btn:active {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent);
}
.lmcp-dock-inline-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-height: 36px;
  padding: 6px 10px 6px 12px;
}
.lmcp-dock-left, .lmcp-dock-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.lmcp-dock-left {
  gap: 8px;
  flex: 1 1 auto;
}
.lmcp-dock-right {
  flex: none;
  flex-wrap: wrap;
}
.lmcp-progress-track {
  position: relative;
  height: 2px;
  width: 100%;
  overflow: hidden;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
}
.lmcp-progress-bar {
  position: absolute;
  inset: 0 auto 0 0;
  width: 38%;
  background: var(--dsw-alias-brand-primary);
  animation: lmcp-indeterminate 1.15s ease-in-out infinite;
}
@keyframes lmcp-indeterminate {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(300%); }
}
@media (prefers-reduced-motion: reduce) {
  .lmcp-progress-bar {
    width: 100%;
    opacity: 0.55;
    animation: none;
  }
}
.lmcp-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex: none;
  background: var(--dsw-alias-state-idle-primary);
}
.lmcp-dot.ok { background: var(--dsw-alias-state-success-primary); }
.lmcp-dot.accent { background: var(--dsw-alias-brand-primary); }
.lmcp-dot.warn { background: var(--dsw-alias-state-warn-primary); }
.lmcp-dot.err { background: var(--dsw-alias-state-error-primary); }
.lmcp-dot.pulse {
  background: var(--dsw-alias-brand-primary);
  animation: lmcp-pulse 1.4s ease-in-out infinite;
}
@keyframes lmcp-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
.lmcp-title {
  font-weight: 500;
  white-space: nowrap;
}
.lmcp-meta {
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lmcp-pending-images {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, var(--dsw-alias-bg-layer-2));
  color: var(--dsw-alias-label-primary);
  font-size: 11.5px;
}
.lmcp-btn {
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  border-radius: 8px;
  padding: 2px 9px;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
}
@media (hover: hover) {
  .lmcp-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, var(--dsw-alias-bg-layer-2));
  }
}
.lmcp-btn:active:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 13%, var(--dsw-alias-bg-layer-2));
}
.lmcp-btn.ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 2px 7px;
}
@media (hover: hover) {
  .lmcp-btn.ghost:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent);
    color: var(--dsw-alias-label-primary);
  }
}
.lmcp-btn.danger-ghost {
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 2px 7px;
}
@media (hover: hover) {
  .lmcp-btn.danger-ghost:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
    color: var(--dsw-alias-state-error-primary);
  }
}
.lmcp-btn.danger-confirm {
  border-color: var(--dsw-alias-state-error-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-btn.primary {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-bg-base);
}
@media (hover: hover) {
  .lmcp-btn.primary:hover:not(:disabled) {
    background: var(--dsw-alias-brand-primary);
    opacity: 0.9;
  }
}
.lmcp-btn.primary:active:not(:disabled) {
  background: var(--dsw-alias-brand-primary);
  opacity: 0.82;
}
.lmcp-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.lmcp-chevron-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  flex: none;
  transition: background 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .lmcp-chevron-btn:hover {
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent);
    color: var(--dsw-alias-label-primary);
  }
}
.lmcp-chevron-btn:active {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent);
}
.lmcp-chevron-svg {
  display: block;
  transition: transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1);
}
.lmcp-chevron-svg.is-open {
  transform: rotate(180deg);
}
.lmcp-dock-wrap :focus-visible,
.lmcp-config-page :focus-visible,
.lmcp-models-footer-wrap :focus-visible,
.lmcp-header-toggle-btn:focus-visible,
.lmcp-activation-card :focus-visible,
.lmcp-detail-badge:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
@media (prefers-reduced-motion: reduce) {
  .lmcp-btn, .lmcp-chevron-btn, .lmcp-chevron-svg, .lmcp-dot.pulse { transition: none !important; animation: none !important; }
}
.lmcp-panel {
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding: 10px 12px 11px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.lmcp-section {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.lmcp-section + .lmcp-section {
  padding-top: 9px;
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.lmcp-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.lmcp-section-title {
  font-size: 11.5px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary);
}
.lmcp-sess-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.lmcp-sess-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
}
.lmcp-sess-item.is-current {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 42%, var(--dsw-alias-border-l1));
}
.lmcp-sess-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1 1 200px;
}
.lmcp-sess-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-sess-top {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.lmcp-alias-edit-row {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.lmcp-alias-chip {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  font-weight: 550;
  padding: 0 6px;
  border-radius: 5px;
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent);
  color: var(--dsw-alias-label-primary);
}
.lmcp-alias-btn {
  border: 1px solid transparent;
  cursor: pointer;
  line-height: 18px;
  transition: background 120ms ease, border-color 120ms ease;
}
@media (hover: hover) {
  .lmcp-alias-btn:hover:not(:disabled) {
    border-color: var(--dsw-alias-border-l2);
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 13%, transparent);
  }
}
.lmcp-alias-input, .lmcp-text-input {
  font-family: inherit;
  font-size: 12px;
  line-height: 20px;
  height: 26px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.lmcp-alias-input {
  width: 152px;
  height: 24px;
  border-color: var(--dsw-alias-brand-primary);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent);
}
.lmcp-text-input {
  width: 100%;
  max-width: 340px;
}
.lmcp-text-input:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.lmcp-alias-err {
  font-size: 11px;
  color: var(--dsw-alias-state-error-primary);
  line-height: 1.4;
  margin-top: 2px;
}
.lmcp-sid-tag {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 10.5px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.lmcp-badge {
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, transparent);
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
.lmcp-badge.accent {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.lmcp-badge.ok {
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 15%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.lmcp-badge.warn {
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-sess-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.lmcp-sess-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-sess-tail {
  flex: none;
  white-space: nowrap;
}
.lmcp-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1 1 180px;
}
.lmcp-calls {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 120px;
  overflow-y: auto;
}
.lmcp-call-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
}
.lmcp-call-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.lmcp-notice {
  font-size: 11.5px;
  color: var(--dsw-alias-brand-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 240px;
}
.lmcp-notice.warn {
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-notice.err {
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-tip {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1.5;
}
.lmcp-header-toggle-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  flex: none;
  transition: background 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .lmcp-header-toggle-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent);
    color: var(--dsw-alias-label-primary);
  }
}
.lmcp-header-toggle-btn:active:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent);
}
.lmcp-header-toggle-btn.is-open {
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);
  color: var(--dsw-alias-label-primary);
}
.lmcp-header-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
  box-shadow: 0 0 0 1.5px var(--dsw-alias-bg-base);
  pointer-events: none;
}
.lmcp-header-dot.warn {
  background: var(--dsw-alias-state-warn-primary);
}
.lmcp-header-dot.busy {
  background: var(--dsw-alias-brand-primary);
  animation: lmcp-pulse 1.4s ease-in-out infinite;
}
.lmcp-tooltip-bubble {
  display: inline-flex;
  align-items: center;
  position: fixed;
  z-index: 1100;
  width: max-content;
  box-sizing: border-box;
  max-width: min(50vw, calc(100vw - 24px));
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--dsw-alias-bg-base) 32%, transparent);
  font-size: 12.5px;
  line-height: 18px;
  white-space: pre-line;
  overflow-wrap: break-word;
  pointer-events: none;
  transform: translateX(-50%);
  animation: lmcp-tooltip-in 120ms ease-out;
}
@keyframes lmcp-tooltip-in {
  from { opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .lmcp-tooltip-bubble { animation: none; }
}
.lmcp-sync-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.lmcp-sync-seg-btn {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font-family: inherit;
  font-size: 11.5px;
  font-weight: 500;
  padding: 2px 9px;
  border-radius: 5px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.lmcp-sync-seg-btn:hover {
  color: var(--dsw-alias-label-primary);
}
.lmcp-sync-seg-btn.active {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 1px 2px color-mix(in srgb, var(--dsw-alias-bg-base) 20%, transparent);
}
.lmcp-status-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 34%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 11%, transparent);
  color: var(--dsw-alias-state-success-primary);
  border-radius: 8px;
  padding: 2px 9px;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}
.lmcp-status-chip.busy {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.lmcp-status-chip.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-aux-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-select {
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 2px 8px;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
  height: 26px;
  max-width: 240px;
  cursor: pointer;
}
.lmcp-diverge-banner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-2));
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.lmcp-diverge-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-tabs-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.lmcp-tabs-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.lmcp-chat-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
}
.lmcp-chat-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.lmcp-chat-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.lmcp-chat-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 7px 0;
}
.lmcp-setting-row + .lmcp-setting-row {
  border-top: 1px solid var(--dsw-alias-border-l1);
}
.lmcp-setting-label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.lmcp-setting-label .lmcp-mono {
  flex: none;
  max-width: 100%;
  line-height: 1.4;
}
.lmcp-setting-name {
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.lmcp-advanced {
  margin-top: 4px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding-top: 8px;
}
.lmcp-advanced-summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
  user-select: none;
  padding: 2px 0;
}
.lmcp-advanced-summary:hover {
  color: var(--dsw-alias-label-primary);
}
.lmcp-advanced-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 8px;
}
.lmcp-field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
.lmcp-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.lmcp-field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.lmcp-field-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
}
.lmcp-config-page {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--dsw-alias-label-primary);
}
.lmcp-config-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  overflow: hidden;
}
.lmcp-config-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.lmcp-config-card-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 220px;
}
.lmcp-config-card-title {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
.lmcp-config-card-desc {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1.45;
}
.lmcp-model-chips {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.lmcp-model-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.lmcp-model-chip.current {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent);
  color: var(--dsw-alias-state-success-primary);
  font-weight: 500;
}
.lmcp-config-notice-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1));
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.lmcp-config-notice-bar.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-config-notice-bar.err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-models-footer-wrap {
  margin-top: 12px;
}
.lmcp-config-divider {
  height: 1px;
  background: var(--dsw-alias-border-l1);
  margin: 2px 0;
}
.lmcp-detail-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 18px;
  white-space: nowrap;
}
.lmcp-detail-badge.ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 11%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.lmcp-detail-badge.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-detail-badge.busy {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 36%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.lmcp-activation-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, var(--dsw-alias-border-l1));
  background: var(--dsw-specific-sidebar-fill);
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
}
.lmcp-activation-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
}
.lmcp-activation-desc {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1.5;
}
.lmcp-activation-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
@media (pointer: coarse) {
  .lmcp-btn, .lmcp-status-chip, .lmcp-sync-seg-btn, .lmcp-chevron-btn {
    min-height: 36px;
  }
  .lmcp-chevron-btn {
    min-width: 36px;
  }
  .lmcp-alias-input, .lmcp-text-input, .lmcp-select {
    font-size: 16px;
    min-height: 36px;
  }
  .lmcp-dock-bar, .lmcp-config-card-head {
    flex-wrap: wrap;
  }
}
`;

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined' || !document.head) return () => {};
          let styleEl = document.getElementById(STYLE_EL_ID);
          if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = STYLE_EL_ID;
            document.head.appendChild(styleEl);
          }
          styleEl.textContent = WIDGET_CSS;
          return () => {
            const el = document.getElementById(STYLE_EL_ID);
            if (el) el.remove();
          };
        }, 'localmcp-bridge: dock-style');

        // ---- Bilingual locale bridge (optional ctx.get('locale')) ----
        const localeListeners = new Set();
        let localeBoundT = null;
        const readActiveLang = () => {
          const localeSvc = ctx.get?.('locale');
          if (localeSvc && typeof localeSvc.getSnapshot === 'function') {
            const snap = localeSvc.getSnapshot();
            if (snap && typeof snap.locale === 'string') {
              return snap.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en';
            }
          }
          return detectFallbackLang();
        };

        const translate = (key, vars) => {
          if (localeBoundT) {
            try {
              const out = localeBoundT(key, vars);
              if (typeof out === 'string' && out !== key) return out;
            } catch (_) { /* fall back to local dictionary */ }
          }
          const lang = readActiveLang();
          const dict = LOCALE_DICTS[lang] || LOCALE_DICTS.en;
          const raw = (dict && Object.prototype.hasOwnProperty.call(dict, key))
            ? dict[key]
            : (LOCALE_DICTS.en[key] || key);
          return formatTemplate(raw, vars);
        };

        ctx.effect(() => {
          const localeSvc = ctx.get?.('locale');
          const cleanups = [];
          if (localeSvc && typeof localeSvc.register === 'function') {
            try {
              const disp = localeSvc.register(LOCALE_NS, LOCALE_DICTS);
              if (typeof disp === 'function') cleanups.push(disp);
            } catch (_) { /* ignore if host rejects duplicate or test stub */ }
          }
          if (localeSvc && typeof localeSvc.bind === 'function') {
            try {
              localeBoundT = localeSvc.bind(LOCALE_NS);
            } catch (_) {
              localeBoundT = null;
            }
          }
          if (localeSvc && typeof localeSvc.subscribe === 'function') {
            try {
              const unsub = localeSvc.subscribe(() => {
                for (const fn of localeListeners) {
                  try { fn(); } catch (_) {}
                }
              });
              if (typeof unsub === 'function') cleanups.push(unsub);
            } catch (_) { /* ignore */ }
          }
          return () => {
            localeBoundT = null;
            for (const fn of cleanups) {
              try { fn(); } catch (_) {}
            }
          };
        }, 'localmcp-bridge: locale');

        function useBridgeT() {
          const [, setTick] = useState(0);
          useEffect(() => {
            const onLocale = () => setTick((v) => v + 1);
            localeListeners.add(onLocale);
            return () => { localeListeners.delete(onLocale); };
          }, []);
          return translate;
        }

        // ---- Singleton Adaptive BridgeStateStore ----
        function createBridgeStateStore() {
          let currentState = null;
          let timerId = null;
          let inFlight = null;
          let pausedByPluginChange = false;
          let nextSubId = 1;
          let disposed = false;
          const subscribers = new Map(); // id -> { tier, listener }

          const isDocHidden = () => (typeof document !== 'undefined' && Boolean(document.hidden));

          const computeIntervalMs = () => {
            if (subscribers.size === 0 || isDocHidden() || pausedByPluginChange) return null;
            const cdp = currentState && currentState.cdp;
            const browserBusy = Boolean(cdp && cdp.browserStatus === 'busy');
            if (browserBusy) return 2500;
            let hasFast = false;
            let hasNormal = false;
            for (const sub of subscribers.values()) {
              if (sub.tier === 'fast') hasFast = true;
              else if (sub.tier === 'normal') hasNormal = true;
            }
            if (hasFast) return 2500;
            if (hasNormal) return 6000;
            return 20000;
          };

          const clearTimer = () => {
            if (timerId !== null) {
              clearTimeout(timerId);
              timerId = null;
            }
          };

          const schedule = () => {
            clearTimer();
            if (disposed) return;
            const interval = computeIntervalMs();
            if (interval === null) return;
            timerId = setTimeout(() => {
              timerId = null;
              refresh().finally(() => schedule());
            }, interval);
          };

          const publish = (next) => {
            currentState = next;
            for (const sub of subscribers.values()) {
              try { sub.listener(next); } catch (_) {}
            }
            schedule();
          };

          const refresh = () => {
            if (disposed || pausedByPluginChange) return Promise.resolve(currentState);
            if (inFlight) return inFlight;
            const face = readFace(ctx);
            if (!face) return Promise.resolve(currentState);
            inFlight = Promise.resolve()
              .then(() => face.getState())
              .then((raw) => {
                const data = unwrapRemote(raw);
                if (data && typeof data === 'object' && !disposed) {
                  publish(data);
                }
                return currentState;
              })
              .catch(() => currentState)
              .finally(() => {
                inFlight = null;
              });
            return inFlight;
          };

          const subscribe = (tier, listener) => {
            const id = nextSubId++;
            subscribers.set(id, { tier: tier || 'slow', listener });
            if (currentState !== null) {
              try { listener(currentState); } catch (_) {}
            }
            if (!isDocHidden() && !pausedByPluginChange) {
              refresh();
            }
            schedule();
            return () => {
              subscribers.delete(id);
              schedule();
            };
          };

          const setTier = (id, tier) => {
            const sub = subscribers.get(id);
            if (!sub || sub.tier === tier) return;
            sub.tier = tier;
            schedule();
          };

          const setPausedForPluginChange = (paused) => {
            pausedByPluginChange = Boolean(paused);
            if (pausedByPluginChange) {
              clearTimer();
            } else {
              if (!isDocHidden() && subscribers.size > 0) refresh();
              schedule();
            }
          };

          const handleVisibilityChange = () => {
            if (isDocHidden()) {
              clearTimer();
            } else if (subscribers.size > 0 && !pausedByPluginChange) {
              refresh().finally(() => schedule());
            }
          };

          const dispose = () => {
            disposed = true;
            clearTimer();
            subscribers.clear();
          };

          return {
            getSnapshot: () => currentState,
            publish,
            refresh,
            subscribe,
            setTier,
            setPausedForPluginChange,
            handleVisibilityChange,
            dispose,
          };
        }

        const bridgeStore = createBridgeStateStore();
        const publishBridgeState = (next) => bridgeStore.publish(next);

        ctx.effect(() => {
          if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', bridgeStore.handleVisibilityChange);
          }
          let unsubPluginChange = null;
          try {
            const pluginChanges = ctx.get?.('pluginChanges');
            const bundleEntry = pluginChanges && typeof pluginChanges.bundle === 'function'
              ? pluginChanges.bundle(PACKAGE_NAME)
              : null;
            const handleChange = (evt) => {
              if (evt && typeof evt === 'object') {
                const phase = evt.phase || evt.status || '';
                const busy = Boolean(evt.updating || evt.reloading || phase === 'updating' || phase === 'reloading' || phase === 'loading');
                bridgeStore.setPausedForPluginChange(busy);
              }
            };
            if (typeof bundleEntry === 'function') {
              unsubPluginChange = bundleEntry(handleChange);
            } else if (bundleEntry && typeof bundleEntry.subscribe === 'function') {
              unsubPluginChange = bundleEntry.subscribe(handleChange);
            }
          } catch (_) { /* optional service */ }

          return () => {
            if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
              document.removeEventListener('visibilitychange', bridgeStore.handleVisibilityChange);
            }
            if (typeof unsubPluginChange === 'function') {
              try { unsubPluginChange(); } catch (_) {}
            }
            bridgeStore.dispose();
          };
        }, 'localmcp-bridge: state-store');

        ctx.inject(['remote'], (scope) => {
          scope.effect(() => {
            let active = true;
            let mountDisposer = null;
            const remoteSvc = scope.get?.('remote') ?? scope.remote;
            if (remoteSvc && typeof remoteSvc.$mount === 'function') {
              Promise.resolve(remoteSvc.$mount({ package: PACKAGE_NAME, descriptors: DESCRIPTORS }))
                .then((disp) => {
                  if (!active) {
                    if (typeof disp === 'function') disp();
                    return;
                  }
                  if (typeof disp === 'function') mountDisposer = disp;
                  bridgeStore.refresh();
                })
                .catch(() => {});
            }
            return () => {
              active = false;
              if (typeof mountDisposer === 'function') {
                try { mountDisposer(); } catch (_) {}
              }
            };
          }, 'localmcp-bridge: client-mount');
        });

        function openPluginSettingsPage() {
          try {
            const nav = ctx.get?.('pluginNavigation');
            if (nav && typeof nav.openBundle === 'function') {
              nav.openBundle(PACKAGE_NAME);
              return true;
            }
          } catch (_) { /* fallback handled by caller */ }
          return false;
        }

        function hasPluginNavigation() {
          try {
            const nav = ctx.get?.('pluginNavigation');
            return Boolean(nav && typeof nav.openBundle === 'function');
          } catch (_) {
            return false;
          }
        }

        // ---- Unified controller hook shared by ALL UI surfaces ----
        function useBridgeController(tier = 'normal') {
          const t = useBridgeT();
          const [state, setState] = useState(() => bridgeStore.getSnapshot());
          const [busy, setBusy] = useState(false);
          const [notice, setNotice] = useState('');
          const [noticeTone, setNoticeTone] = useState('info'); // 'info' | 'warn' | 'err'
          const [confirmAction, setConfirmAction] = useState(null);
          const [editingSessionId, setEditingSessionId] = useState(null);
          const [editingAlias, setEditingAlias] = useState('');
          const [editingError, setEditingError] = useState('');
          const composingRef = useRef(false);
          const noticeTimerRef = useRef(null);
          const confirmTimerRef = useRef(null);

          useEffect(() => () => {
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
            if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
          }, []);

          useEffect(() => {
            if (!tier) return undefined;
            return bridgeStore.subscribe(tier, (next) => setState(next));
          }, [tier]);

          const showNotice = useCallback((msg, toneOrErr = false) => {
            if (!msg) return;
            const tone = toneOrErr === true ? 'err' : (toneOrErr === 'warn' || toneOrErr === 'err' ? toneOrErr : 'info');
            setNotice(msg);
            setNoticeTone(tone);
            if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
            noticeTimerRef.current = setTimeout(() => {
              setNotice('');
              setNoticeTone('info');
              noticeTimerRef.current = null;
            }, 3500);
          }, []);

          const armOrRunConfirm = useCallback((kind, onConfirmed) => {
            if (confirmAction === kind) {
              if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
              confirmTimerRef.current = null;
              setConfirmAction(null);
              onConfirmed();
              return;
            }
            setConfirmAction(kind);
            if (confirmTimerRef.current) clearTimeout(confirmTimerRef.current);
            confirmTimerRef.current = setTimeout(() => {
              setConfirmAction((prev) => (prev === kind ? null : prev));
              confirmTimerRef.current = null;
            }, 4000);
          }, [confirmAction]);

          const refresh = useCallback(() => bridgeStore.refresh(), []);

          const runAction = useCallback(async (fn, formatFeedback) => {
            const face = readFace(ctx);
            if (!face) {
              showNotice(t('bridgeNotReady'), 'err');
              return null;
            }
            setBusy(true);
            try {
              const res = unwrapRemote(await fn(face));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) {
                publishBridgeState(res);
              } else {
                await bridgeStore.refresh();
              }
              let feedback = null;
              if (typeof formatFeedback === 'function') {
                feedback = formatFeedback(res, t);
              } else if (res && res.cdpAction) {
                feedback = formatCdpFeedback(res, t, formatFeedback);
              } else if (typeof formatFeedback === 'string' && formatFeedback) {
                feedback = { msg: formatFeedback, tone: 'info' };
              }
              if (feedback) {
                if (typeof feedback === 'string') showNotice(feedback, 'info');
                else if (feedback.msg) {
                  showNotice(feedback.msg, feedback.isErr ? 'err' : (feedback.isWarn ? 'warn' : (feedback.tone || 'info')));
                }
              }
              return res;
            } catch (err) {
              showNotice((err && err.message) || t('actionFailed'), 'err');
              return null;
            } finally {
              setBusy(false);
            }
          }, [showNotice, t]);

          const startRename = useCallback((s) => {
            setEditingSessionId(s.sessionId);
            setEditingAlias(s.alias || '');
            setEditingError('');
          }, []);

          const cancelRename = useCallback(() => {
            setEditingSessionId(null);
            setEditingAlias('');
            setEditingError('');
          }, []);

          const commitRename = useCallback(async (s) => {
            const nextAlias = editingAlias.trim();
            if (!nextAlias || nextAlias === s.alias) {
              cancelRename();
              return;
            }
            const face = readFace(ctx);
            if (!face) {
              setEditingError(t('bridgeNotReady'));
              return;
            }
            setBusy(true);
            setEditingError('');
            try {
              const res = unwrapRemote(await face.renameSessionAlias({ sessionId: s.sessionId, alias: nextAlias }));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) {
                publishBridgeState(res);
              } else {
                await bridgeStore.refresh();
              }
              cancelRename();
              showNotice(t('renamedTo', { alias: nextAlias }), 'info');
            } catch (err) {
              setEditingError((err && err.message) || t('renameFailed'));
            } finally {
              setBusy(false);
            }
          }, [editingAlias, cancelRename, showNotice, t]);

          return {
            t,
            state,
            busy,
            notice,
            noticeTone,
            noticeIsErr: noticeTone === 'err',
            confirmAction,
            editingSessionId,
            editingAlias,
            editingError,
            setEditingAlias,
            setEditingError,
            composingRef,
            showNotice,
            armOrRunConfirm,
            refresh,
            runAction,
            startRename,
            cancelRename,
            commitRename,
          };
        }

        function renderProgressBar(active) {
          if (!active) return null;
          return h('div', { className: 'lmcp-progress-track', role: 'progressbar', 'aria-busy': 'true' },
            h('div', { className: 'lmcp-progress-bar' })
          );
        }

        function renderNoticeBar(ctrl) {
          if (!ctrl.notice) return null;
          const cls = ctrl.noticeTone === 'err' ? ' err' : (ctrl.noticeTone === 'warn' ? ' warn' : '');
          return h('div', {
            className: `lmcp-config-notice-bar${cls}`,
            role: 'status',
            'aria-live': 'polite',
          }, ctrl.notice);
        }

        // Shared Sessions & Recent Tool Calls renderer (ZERO drift between Dock Tab 2 and Config Card 3).
        function renderSessionsSection(ctrl, { currentSessionId = '', titleKey = 'activeSessionsTitle', description = '' } = {}) {
          const t = ctrl.t;
          const state = ctrl.state;
          const exposedSessions = (state && Array.isArray(state.exposedSessions)) ? state.exposedSessions : [];
          const exposedCount = exposedSessions.length;
          const recentCalls = (state && Array.isArray(state.recentCalls)) ? state.recentCalls : [];
          const isCurrentExposed = Boolean(currentSessionId && exposedSessions.some((s) => s.sessionId === currentSessionId));

          return h('div', { className: 'lmcp-section' },
            h('div', { className: 'lmcp-section-head' },
              h('div', { className: 'lmcp-config-card-title-wrap' },
                h('span', { className: titleKey === 'configSessionsTitle' ? 'lmcp-config-card-title' : 'lmcp-section-title' },
                  t(titleKey, { count: exposedCount })
                ),
                description ? h('span', { className: 'lmcp-config-card-desc' }, description) : null
              ),
              h('div', { className: 'lmcp-dock-right' },
                currentSessionId && !isCurrentExposed
                  ? h('button', {
                      className: 'lmcp-btn primary',
                      type: 'button',
                      disabled: ctrl.busy,
                      onClick: () => ctrl.runAction((f) => f.exposeSession({ sessionId: currentSessionId }), t('exposedCurrentNotice')),
                    }, t('exposeCurrentSession'))
                  : null,
                exposedCount > 1
                  ? h('button', {
                      className: `lmcp-btn ${ctrl.confirmAction === 'clear' ? 'danger-confirm' : 'danger-ghost'}`,
                      type: 'button',
                      disabled: ctrl.busy,
                      onClick: () => ctrl.armOrRunConfirm('clear', () => ctrl.runAction((f) => f.clearExposed(), t('clearExposedNotice'))),
                    }, ctrl.confirmAction === 'clear' ? t('confirmClear') : t('clearAll'))
                  : null,
                h('button', {
                  className: 'lmcp-btn ghost',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: () => ctrl.refresh(),
                }, t('refresh'))
              )
            ),
            exposedCount > 0
              ? h('div', { className: 'lmcp-sess-list' },
                  exposedSessions.map((s) => {
                    const isHere = Boolean(currentSessionId && s.sessionId === currentSessionId);
                    const isEditing = ctrl.editingSessionId === s.sessionId;
                    const activeLabel = formatLastActive(s.lastActiveAt, t);
                    const tailMeta = [activeLabel || null, t('toolCount', { count: s.toolCount || 0 })].filter(Boolean).join(' · ');
                    return h('div', {
                      key: s.sessionId,
                      className: `lmcp-sess-item${isHere ? ' is-current' : ''}`,
                    },
                      h('div', { className: 'lmcp-sess-main' },
                        h('span', { className: 'lmcp-dot ok' }),
                        h('div', { className: 'lmcp-sess-text' },
                          h('div', { className: 'lmcp-sess-top' },
                            isEditing
                              ? h('div', { className: 'lmcp-alias-edit-row' },
                                  h('input', {
                                    className: 'lmcp-alias-input',
                                    type: 'text',
                                    value: ctrl.editingAlias,
                                    autoFocus: true,
                                    maxLength: 32,
                                    disabled: ctrl.busy,
                                    placeholder: t('editAliasPlaceholder'),
                                    'aria-label': t('editAliasLabel', { alias: s.alias }),
                                    onChange: (e) => {
                                      ctrl.setEditingAlias(e.target.value);
                                      if (ctrl.editingError) ctrl.setEditingError('');
                                    },
                                    onCompositionStart: () => { ctrl.composingRef.current = true; },
                                    onCompositionEnd: () => { ctrl.composingRef.current = false; },
                                    onKeyDown: (e) => {
                                      if (ctrl.composingRef.current || (e.nativeEvent && e.nativeEvent.isComposing) || e.keyCode === 229) {
                                        return;
                                      }
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        ctrl.commitRename(s);
                                      } else if (e.key === 'Escape') {
                                        e.preventDefault();
                                        ctrl.cancelRename();
                                      }
                                    },
                                  }),
                                  h('button', {
                                    className: 'lmcp-btn primary',
                                    type: 'button',
                                    disabled: ctrl.busy,
                                    onClick: () => ctrl.commitRename(s),
                                  }, t('save')),
                                  h('button', {
                                    className: 'lmcp-btn ghost',
                                    type: 'button',
                                    disabled: ctrl.busy,
                                    onClick: () => ctrl.cancelRename(),
                                  }, t('cancel'))
                                )
                              : h('button', {
                                  className: 'lmcp-alias-chip lmcp-alias-btn',
                                  type: 'button',
                                  disabled: ctrl.busy,
                                  title: t('editAliasHint'),
                                  'aria-label': t('editAliasLabel', { alias: s.alias }),
                                  onClick: () => ctrl.startRename(s),
                                }, s.alias),
                            s.shortId ? h('span', { className: 'lmcp-sid-tag', title: `Session ID: ${s.sessionId}` }, `#${s.shortId}`) : null,
                            isHere ? h('span', { className: 'lmcp-badge accent' }, t('badgeCurrent')) : null,
                            s.isDefault ? h('span', { className: 'lmcp-badge ok' }, t('badgeDefault')) : null,
                            s.remoteHost ? h('span', { className: 'lmcp-badge' }, t('badgeRemote', { host: s.remoteHost })) : null
                          ),
                          isEditing && ctrl.editingError
                            ? h('div', { className: 'lmcp-alias-err', role: 'alert' }, ctrl.editingError)
                            : null,
                          h('div', { className: 'lmcp-sess-sub', title: `${s.cwd || ''}${s.cwd ? ' · ' : ''}${s.sessionId}` },
                            h('span', { className: 'lmcp-sess-path' }, s.cwd || t('unknownCwd')),
                            h('span', { className: 'lmcp-sess-tail' }, `· ${tailMeta}`)
                          )
                        )
                      ),
                      h('div', { className: 'lmcp-dock-right' },
                        !s.isDefault
                          ? h('button', {
                              className: 'lmcp-btn ghost',
                              type: 'button',
                              disabled: ctrl.busy,
                              onClick: () => ctrl.runAction((f) => f.setDefaultSession({ sessionId: s.sessionId }), t('setDefaultNotice', { alias: s.alias })),
                            }, t('setAsDefault'))
                          : null,
                        h('button', {
                          className: 'lmcp-btn danger-ghost',
                          type: 'button',
                          disabled: ctrl.busy,
                          onClick: () => ctrl.runAction((f) => f.removeSession({ sessionId: s.sessionId }), t('removeNotice', { alias: s.alias })),
                        }, t('remove'))
                      )
                    );
                  })
                )
              : h('div', { className: 'lmcp-tip' }, t('emptySessions')),
            recentCalls.length > 0
              ? h(React.Fragment, null,
                  h('div', { className: 'lmcp-config-divider' }),
                  h('div', { className: 'lmcp-section-head' },
                    h('span', { className: 'lmcp-section-title' }, t('recentCallsTitle')),
                    h('button', {
                      className: 'lmcp-btn ghost',
                      type: 'button',
                      disabled: ctrl.busy,
                      onClick: () => ctrl.runAction((f) => f.clearRecentCalls(), t('clearCallsNotice')),
                    }, t('clearCalls'))
                  ),
                  h('div', { className: 'lmcp-calls' },
                    recentCalls.slice(0, 6).map((c) => h('div', { key: c.id, className: 'lmcp-call-item' },
                      h('div', { className: 'lmcp-call-left' },
                        c.sessionAlias ? h('span', { className: 'lmcp-alias-chip' }, c.sessionAlias) : null,
                        h('span', { className: 'lmcp-mono', title: `${c.tool} ${c.argsSummary || ''}` }, `${c.tool} ${c.argsSummary || ''}`)
                      ),
                      h('span', { className: 'lmcp-meta' }, c.status === 'running' ? t('callRunning') : `${c.durationMs}ms · ${c.status}`)
                    ))
                  )
                )
              : null
          );
        }

        function AdvancedSettingsDetails({ ctrl, state, cdpInfo }) {
          const t = ctrl.t;
          const rtSettings = (cdpInfo && cdpInfo.runtimeSettings && typeof cdpInfo.runtimeSettings === 'object')
            ? cdpInfo.runtimeSettings
            : ((state && state.settings && typeof state.settings === 'object') ? state.settings : {});
          const canEditPort = (cdpInfo && typeof cdpInfo.canEditPort === 'boolean')
            ? cdpInfo.canEditPort
            : (rtSettings.canEditPort !== false);
          const currentPortVal = rtSettings.port ?? (state && state.port) ?? '';
          const [draft, setDraft] = useState(() => ({
            cdpUrl: String(rtSettings.cdpUrl || ''),
            mcpMentionName: String(rtSettings.mcpMentionName || ''),
            port: String(currentPortVal),
            chromeBin: String(rtSettings.chromeBin || ''),
            chromeProfileDir: String(rtSettings.chromeProfileDir || ''),
          }));
          const [dirty, setDirty] = useState(false);

          useEffect(() => {
            if (dirty) return;
            setDraft({
              cdpUrl: String(rtSettings.cdpUrl || ''),
              mcpMentionName: String(rtSettings.mcpMentionName || ''),
              port: String(currentPortVal),
              chromeBin: String(rtSettings.chromeBin || ''),
              chromeProfileDir: String(rtSettings.chromeProfileDir || ''),
            });
          }, [dirty, rtSettings.cdpUrl, rtSettings.mcpMentionName, currentPortVal, rtSettings.chromeBin, rtSettings.chromeProfileDir]);

          const updateField = (key, val) => {
            setDirty(true);
            setDraft((prev) => ({ ...prev, [key]: val }));
          };

          const handleSave = async () => {
            const payload = {
              cdpUrl: draft.cdpUrl.trim(),
              mcpMentionName: draft.mcpMentionName.trim(),
              chromeBin: draft.chromeBin.trim(),
              chromeProfileDir: draft.chromeProfileDir.trim(),
            };
            if (canEditPort && draft.port.trim()) {
              const parsedPort = Number(draft.port.trim());
              const curPortNum = Number(currentPortVal);
              if (!Number.isFinite(parsedPort)) {
                ctrl.showNotice(t('actionFailed'), 'err');
                return;
              }
              if (parsedPort !== curPortNum) {
                payload.port = parsedPort;
              }
            }
            const res = await ctrl.runAction((f) => f.updateSettings(payload), (r, tr) => formatCdpFeedback(r, tr, tr('settingsSaved')));
            if (res) setDirty(false);
          };

          return h('details', { className: 'lmcp-advanced' },
            h('summary', { className: 'lmcp-advanced-summary' }, t('advancedTitle')),
            h('div', { className: 'lmcp-advanced-body' },
              h('div', { className: 'lmcp-tip' }, t('advancedDesc')),
              h('div', { className: 'lmcp-field-grid' },
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advCdpUrl')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'text',
                    value: draft.cdpUrl,
                    placeholder: (cdpInfo && cdpInfo.cdpUrl) ? cdpInfo.cdpUrl : t('advCdpUrlHint'),
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('cdpUrl', e.target.value),
                  })
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advMentionName')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'text',
                    value: draft.mcpMentionName,
                    placeholder: t('advMentionNameHint'),
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('mcpMentionName', e.target.value),
                  })
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advPort')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'number',
                    min: 0,
                    max: 65535,
                    value: draft.port,
                    disabled: ctrl.busy || !canEditPort,
                    onChange: (e) => updateField('port', e.target.value),
                  }),
                  !canEditPort ? h('span', { className: 'lmcp-field-hint' }, t('advPortLocked')) : null
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advChromeBin')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'text',
                    value: draft.chromeBin,
                    placeholder: t('advChromeBinHint'),
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('chromeBin', e.target.value),
                  })
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advProfileDir')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'text',
                    value: draft.chromeProfileDir,
                    placeholder: (cdpInfo && cdpInfo.profileDir) ? cdpInfo.profileDir : t('advProfileDirHint'),
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('chromeProfileDir', e.target.value),
                  })
                )
              ),
              h('div', { className: 'lmcp-dock-right' },
                h('button', {
                  className: 'lmcp-btn primary',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: handleSave,
                }, t('advSave'))
              )
            )
          );
        }

        function GlobalSettingsRows({ ctrl, includeAdvanced = false }) {
          const t = ctrl.t;
          const state = ctrl.state;
          const cdpInfo = (state && state.cdp && typeof state.cdp === 'object') ? state.cdp : null;
          const auxRouting = (cdpInfo && cdpInfo.auxRouting && typeof cdpInfo.auxRouting === 'object')
            ? cdpInfo.auxRouting
            : { mode: 'auto', provider: '', model: '' };
          const availableAuxModels = (cdpInfo && Array.isArray(cdpInfo.availableAuxModels)) ? cdpInfo.availableAuxModels : [];
          const autoAuxTarget = (cdpInfo && cdpInfo.autoAuxTarget) || '';
          const mcpUrl = (state && state.url) || 'http://127.0.0.1:19876/mcp';
          const mcpListening = Boolean(state && state.listening);

          const handleAuxModeChange = (nextMode) => {
            let nextProvider = '';
            let nextModel = '';
            if (nextMode === 'model') {
              if (auxRouting.provider && auxRouting.model) {
                nextProvider = auxRouting.provider;
                nextModel = auxRouting.model;
              } else if (availableAuxModels.length > 0) {
                nextProvider = availableAuxModels[0].provider;
                nextModel = availableAuxModels[0].model;
              }
            }
            ctrl.runAction(
              (f) => f.setAuxRouting({
                mode: nextMode,
                provider: nextProvider,
                model: nextModel,
              }),
              () => ({
                msg: nextMode === 'auto'
                  ? t('auxUpdatedAuto')
                  : (nextMode === 'model'
                    ? t('auxUpdatedModel')
                    : (nextMode === 'tab' ? t('auxUpdatedTab') : t('auxUpdatedOff'))),
                tone: 'info',
              })
            );
          };

          const handleAuxModelChange = (val) => {
            const sep = val.indexOf('::');
            if (sep <= 0) return;
            const provider = val.slice(0, sep);
            const model = val.slice(sep + 2);
            ctrl.runAction(
              (f) => f.setAuxRouting({ mode: 'model', provider, model }),
              () => ({ msg: t('auxUpdatedModelTarget', { provider, model }), tone: 'info' })
            );
          };

          return h('div', { className: 'lmcp-section' },
            h('div', { className: 'lmcp-setting-row' },
              h('div', { className: 'lmcp-setting-label' },
                h('span', { className: 'lmcp-setting-name' }, t('auxTitle')),
                h('span', { className: 'lmcp-meta' }, t('auxDesc'))
              ),
              h('div', { className: 'lmcp-aux-controls' },
                h('select', {
                  className: 'lmcp-select',
                  value: auxRouting.mode || 'auto',
                  disabled: ctrl.busy,
                  'aria-label': t('auxAria'),
                  onChange: (e) => handleAuxModeChange(e.target.value),
                },
                  h('option', { value: 'auto' }, autoAuxTarget ? t('auxAutoTarget', { target: autoAuxTarget }) : t('auxAuto')),
                  h('option', { value: 'model', disabled: availableAuxModels.length === 0 }, t('auxModelOption')),
                  h('option', { value: 'tab' }, t('auxTab')),
                  h('option', { value: 'off' }, t('auxOff'))
                ),
                auxRouting.mode === 'model' && availableAuxModels.length > 0
                  ? h('select', {
                      className: 'lmcp-select',
                      value: (auxRouting.provider && auxRouting.model)
                        ? `${auxRouting.provider}::${auxRouting.model}`
                        : `${availableAuxModels[0].provider}::${availableAuxModels[0].model}`,
                      disabled: ctrl.busy,
                      'aria-label': t('auxModelAria'),
                      onChange: (e) => handleAuxModelChange(e.target.value),
                    },
                      availableAuxModels.map((m) => h('option', {
                        key: `${m.provider}::${m.model}`,
                        value: `${m.provider}::${m.model}`,
                      }, m.label || `${m.provider} / ${m.model}`))
                    )
                  : null
              )
            ),
            h('div', { className: 'lmcp-setting-row' },
              h('div', { className: 'lmcp-setting-label' },
                h('span', { className: 'lmcp-setting-name' },
                  `${t('mcpTitle')} `,
                  state
                    ? h('span', { className: `lmcp-badge ${mcpListening ? 'ok' : 'warn'}` },
                        mcpListening ? t('mcpStatusOnline', { port: state.port, count: state.toolCount || 0 }) : t('mcpStatusOffline')
                      )
                    : null
                ),
                h('span', { className: 'lmcp-mono', title: mcpUrl }, mcpUrl),
                h('span', { className: 'lmcp-meta', title: t('bridgeConnectorHint') }, t('bridgeConnectorHint'))
              ),
              h('div', { className: 'lmcp-dock-right' },
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  onClick: async () => {
                    try {
                      await copyToClipboard(mcpUrl);
                      ctrl.showNotice(t('copiedUrl'), 'info');
                    } catch (_) {
                      ctrl.showNotice(t('copyFailed'), true);
                    }
                  },
                }, t('copyUrl')),
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: async () => {
                    const face = readFace(ctx);
                    if (!face) {
                      ctrl.showNotice(t('bridgeNotReady'), true);
                      return;
                    }
                    try {
                      const data = unwrapRemote(await face.getToken());
                      await copyToClipboard(data.token);
                      ctrl.showNotice(t('copiedToken'), 'info');
                    } catch (_) {
                      ctrl.showNotice(t('copyTokenFailed'), true);
                    }
                  },
                }, t('copyToken')),
                h('button', {
                  className: `lmcp-btn ${ctrl.confirmAction === 'rotate' ? 'danger-confirm' : 'ghost'}`,
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: () => ctrl.armOrRunConfirm('rotate', () => ctrl.runAction((f) => f.rotateToken(), () => ({ msg: t('rotatedToken'), tone: 'info' }))),
                }, ctrl.confirmAction === 'rotate' ? t('confirmRotate') : t('rotate'))
              )
            ),
            includeAdvanced ? h(AdvancedSettingsDetails, { ctrl, state, cdpInfo }) : null
          );
        }

        function deriveCdpStatus(state, currentSessionId) {
          const cdpInfo = (state && state.cdp && typeof state.cdp === 'object') ? state.cdp : null;
          const exposedSessions = (state && Array.isArray(state.exposedSessions)) ? state.exposedSessions : [];
          const isExposedHere = Boolean(currentSessionId && exposedSessions.some((s) => s.sessionId === currentSessionId));
          const myBinding = (cdpInfo && cdpInfo.bindings && currentSessionId) ? (cdpInfo.bindings[currentSessionId] || null) : null;
          const isBoundHere = Boolean(myBinding && myBinding.chatUrl);
          const browserStatus = (cdpInfo && cdpInfo.browserStatus) || 'disconnected';
          const browserConnected = browserStatus === 'connected' || browserStatus === 'busy';
          const browserBusy = browserStatus === 'busy';
          const browserNeedsLogin = browserStatus === 'needs_login';
          const models = (cdpInfo && Array.isArray(cdpInfo.models)) ? cdpInfo.models : [];
          const modelCount = (cdpInfo && typeof cdpInfo.modelCount === 'number') ? cdpInfo.modelCount : models.length;
          const isDivergedHere = Boolean(myBinding && myBinding.diverged);
          const divergenceInfo = (myBinding && myBinding.divergence) || null;
          const pendingImageCount = (cdpInfo && cdpInfo.pendingImageCounts && currentSessionId)
            ? Number(cdpInfo.pendingImageCounts[currentSessionId] || 0)
            : 0;
          return {
            cdpInfo,
            exposedSessions,
            exposedCount: exposedSessions.length,
            isExposedHere,
            myBinding,
            isBoundHere,
            browserStatus,
            browserConnected,
            browserBusy,
            browserNeedsLogin,
            models,
            modelCount,
            isDivergedHere,
            divergenceInfo,
            pendingImageCount,
          };
        }

        // ---- Slot 1: Header Toggle Button ----
        function BridgeHeaderToggleInner(props) {
          const t = useBridgeT();
          const currentSessionId = props && props.sessionId ? String(props.sessionId) : '';
          const [dockOpen, setOpen] = useDockOpen(currentSessionId);
          const [state, setState] = useState(() => bridgeStore.getSnapshot());
          const isGeminiModel = isGeminiModelSelected(props);

          useEffect(() => bridgeStore.subscribe('slow', (next) => setState(next)), []);

          const info = deriveCdpStatus(state, currentSessionId);

          // Strict per-session dot priority: Amber > Pulsing Blue > Green > None.
          let dotCls = '';
          let statusText = '';
          if (info.isDivergedHere) {
            dotCls = 'lmcp-header-dot warn';
            statusText = t('headerDivergedStatus');
          } else if (isGeminiModel && info.browserNeedsLogin) {
            dotCls = 'lmcp-header-dot warn';
            statusText = t('headerNeedsLoginStatus');
          } else if (info.browserBusy && (info.isBoundHere || isGeminiModel)) {
            dotCls = 'lmcp-header-dot busy';
            statusText = t('headerBusyStatus');
          } else if (info.isBoundHere) {
            dotCls = 'lmcp-header-dot';
            statusText = t('headerBoundStatus');
          } else if (info.isExposedHere) {
            dotCls = 'lmcp-header-dot';
            statusText = t('headerExposedStatus');
          }

          const baseLabel = dockOpen
            ? t('headerHideLabel', { title: t('shortTitle') })
            : t('headerOpenLabel', { title: t('shortTitle') });
          const label = statusText ? `${baseLabel} · ${statusText}` : baseLabel;

          return h(DshTooltip, { label, side: 'bottom', delayMs: 450 },
            h('button', {
              className: `lmcp-header-toggle-btn${dockOpen ? ' is-open' : ''}`,
              type: 'button',
              'aria-label': label,
              'aria-expanded': dockOpen ? 'true' : 'false',
              onClick: () => {
                if (dockOpen) setOpen(false);
                else setOpen(true, { expand: true });
              },
            },
              renderGeminiSparkleIcon(),
              dotCls ? h('span', { className: dotCls, 'aria-hidden': true }) : null
            )
          );
        }

        function BridgeHeaderToggle(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(BridgeHeaderToggleInner, props)
          );
        }

        // ---- Slot 2: Conversation Input Dock ----
        function BridgeDockWidgetInner(props) {
          const currentSessionId = props && props.sessionId ? String(props.sessionId) : '';
          const [dockOpen, setDockOpenForSession] = useDockOpen(currentSessionId);
          const [expanded, setExpanded] = useState(() => consumeDockExpandOnOpen(currentSessionId));
          const [activeTab, setActiveTab] = useState(() => consumeDockTabOnOpen(currentSessionId) || 'chat');
          const isGeminiModel = isGeminiModelSelected(props);
          const isBlank = useIsBlankSession(props);

          const tier = (dockOpen && expanded) ? 'fast' : (dockOpen ? 'normal' : 'slow');
          const ctrl = useBridgeController(tier);
          const t = ctrl.t;
          const state = ctrl.state;
          const info = deriveCdpStatus(state, currentSessionId);

          useEffect(() => {
            const wantTab = consumeDockTabOnOpen(currentSessionId);
            if (wantTab) setActiveTab(wantTab);
            if (consumeDockExpandOnOpen(currentSessionId)) {
              setExpanded(true);
            } else if (!getDockOpen(currentSessionId)) {
              setExpanded(false);
            }
            const onVisChange = (changedId, nextOpen, shouldExpand, nextTab) => {
              if (changedId !== currentSessionId) return;
              if (nextOpen && nextTab) {
                dockTabOnOpen.delete(currentSessionId);
                setActiveTab(nextTab);
              }
              if (nextOpen && shouldExpand) {
                dockExpandOnOpen.delete(currentSessionId);
                setExpanded(true);
              } else if (!nextOpen) {
                setExpanded(false);
              }
            };
            dockVisListeners.add(onVisChange);
            return () => { dockVisListeners.delete(onVisChange); };
          }, [currentSessionId]);

          useEffect(() => {
            if (!expanded) ctrl.cancelRename();
          }, [expanded, ctrl.cancelRename]);

          // Blank new session: clean 1-line onboarding ONLY if Gemini model selected & disconnected/needs_login.
          if (isBlank) {
            if (!isGeminiModel || !state || (info.browserConnected && !info.browserNeedsLogin)) {
              return null;
            }
            return h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
              h('div', { className: `lmcp-dock-card${info.browserNeedsLogin ? ' warn-strip' : ''}` },
                renderProgressBar(ctrl.busy),
                h('div', { className: 'lmcp-dock-inline-strip' },
                  h('div', { className: 'lmcp-dock-left' },
                    h('span', { className: `lmcp-dot ${info.browserNeedsLogin ? 'warn' : ''}` }),
                    h('span', { className: 'lmcp-meta' }, t('blankOnboarding'))
                  ),
                  h('div', { className: 'lmcp-dock-right' },
                    h('button', {
                      className: info.browserNeedsLogin ? 'lmcp-status-chip warn' : 'lmcp-btn primary',
                      type: 'button',
                      disabled: ctrl.busy,
                      onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                    }, info.browserNeedsLogin ? t('chipLoginLong') : t('launchBrowser'))
                  )
                )
              )
            );
          }

          // Active session collapsed: show slim divergence alert or pending-image strip when relevant.
          if (!dockOpen) {
            if (info.isDivergedHere) {
              return h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: 'lmcp-dock-card warn-strip', role: 'alert' },
                  renderProgressBar(ctrl.busy),
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: 'lmcp-dot warn' }),
                      h('span', { className: 'lmcp-meta' }, t('divergeAlertCompact'))
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      h('button', {
                        className: 'lmcp-btn',
                        type: 'button',
                        onClick: () => setDockOpenForSession(true, { expand: true, tab: 'chat' }),
                      }, t('divergeActionBtn'))
                    )
                  )
                )
              );
            }
            if (info.pendingImageCount > 0) {
              return h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: 'lmcp-dock-card' },
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: 'lmcp-dot accent' }),
                      h('span', { className: 'lmcp-meta' }, t('pendingImages', { count: info.pendingImageCount }))
                    )
                  )
                )
              );
            }
            return null;
          }

          let dotCls = 'lmcp-dot';
          let statusLabel = t('checkingStatus');
          if (state) {
            if (!state.listening) {
              dotCls = 'lmcp-dot err';
              statusLabel = t('mcpListenFailed', { port: state.port });
            } else if (info.browserBusy) {
              dotCls = 'lmcp-dot pulse';
              statusLabel = info.isBoundHere ? t('browserBusyBound') : t('browserBusy');
            } else if (info.browserNeedsLogin) {
              dotCls = 'lmcp-dot warn';
              statusLabel = t('browserNeedsLogin');
            } else if (info.isDivergedHere) {
              dotCls = 'lmcp-dot warn';
              statusLabel = t('browserDiverged');
            } else if (info.browserConnected && info.isBoundHere) {
              dotCls = 'lmcp-dot ok';
              statusLabel = (info.myBinding && info.myBinding.title)
                ? info.myBinding.title.replace(/\s*-\s*Google Gemini$/i, '')
                : t('browserBoundDefault');
            } else if (info.browserConnected) {
              dotCls = 'lmcp-dot ok';
              statusLabel = info.modelCount > 0
                ? t('browserReadyModels', { count: info.modelCount })
                : t('browserReady');
            } else {
              dotCls = 'lmcp-dot';
              statusLabel = t('browserDisconnected');
            }
          }

          const navAvailable = hasPluginNavigation();
          const tabs = navAvailable ? ['chat', 'sessions'] : ['chat', 'sessions', 'settings'];
          const safeActiveTab = tabs.includes(activeTab) ? activeTab : 'chat';
          const handleTabKeyDown = (e) => {
            const idx = tabs.indexOf(safeActiveTab);
            if (idx < 0) return;
            let nextIdx = idx;
            if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
            else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
            else if (e.key === 'Home') nextIdx = 0;
            else if (e.key === 'End') nextIdx = tabs.length - 1;
            else return;
            e.preventDefault();
            setActiveTab(tabs[nextIdx]);
          };

          const handleSyncAction = (mode) => {
            if (!currentSessionId) return;
            ctrl.runAction((f) => f.syncCdpSession({ sessionId: currentSessionId, mode }));
          };

          const tabId = (name) => `lmcp-tab-${currentSessionId || 's'}-${name}`;
          const panelId = (name) => `lmcp-tabpanel-${currentSessionId || 's'}-${name}`;
          const noticeCls = ctrl.noticeTone === 'err' ? ' err' : (ctrl.noticeTone === 'warn' ? ' warn' : '');

          return h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
            h('div', { className: 'lmcp-dock-card' },
              renderProgressBar(ctrl.busy),
              h('div', { className: 'lmcp-dock-bar' },
                h('button', {
                  className: 'lmcp-dock-toggle-btn',
                  type: 'button',
                  'aria-expanded': expanded ? 'true' : 'false',
                  onClick: () => setExpanded((v) => !v),
                },
                  h('span', { className: dotCls }),
                  h('span', { className: 'lmcp-title' }, t('shortTitle')),
                  h('span', { className: 'lmcp-meta' }, statusLabel),
                  ctrl.notice
                    ? h('span', {
                        className: `lmcp-notice${noticeCls}`,
                        role: 'status',
                        'aria-live': 'polite',
                        title: ctrl.notice,
                      }, `· ${ctrl.notice}`)
                    : null
                ),
                h('div', { className: 'lmcp-dock-right' },
                  !state
                    ? null
                    : (info.browserConnected
                        ? h(DshTooltip, { label: t('connectedTooltip'), side: 'top' },
                            h('button', {
                              className: `lmcp-status-chip${info.browserBusy ? ' busy' : ''}`,
                              type: 'button',
                              disabled: ctrl.busy,
                              onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                            },
                              h('span', { className: `lmcp-dot ${info.browserBusy ? 'pulse' : 'ok'}` }),
                              info.browserBusy ? t('chipGenerating') : t('chipConnected')
                            )
                          )
                        : (info.browserNeedsLogin
                            ? h('button', {
                                className: 'lmcp-status-chip warn',
                                type: 'button',
                                disabled: ctrl.busy,
                                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                              }, t('chipLogin'))
                            : h(DshTooltip, { label: t('launchTooltip'), side: 'top' },
                                h('button', {
                                  className: 'lmcp-btn primary',
                                  type: 'button',
                                  disabled: ctrl.busy,
                                  onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                                }, t('launchBrowser'))
                              ))),
                  currentSessionId && info.isBoundHere
                    ? h('button', {
                        className: 'lmcp-btn',
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.runAction((f) => f.focusCdpTab({ sessionId: currentSessionId })),
                      }, t('openChat'))
                    : null,
                  h(DshTooltip, { label: expanded ? t('collapseDetails') : t('expandDetails'), side: 'bottom' },
                    h('button', {
                      className: 'lmcp-chevron-btn',
                      type: 'button',
                      'aria-label': expanded ? t('collapseDetails') : t('expandDetails'),
                      'aria-expanded': expanded ? 'true' : 'false',
                      onClick: () => setExpanded((v) => !v),
                    }, renderChevronIcon(expanded))
                  ),
                  h(DshTooltip, { label: t('hideDock'), side: 'bottom' },
                    h('button', {
                      className: 'lmcp-chevron-btn',
                      type: 'button',
                      'aria-label': t('hideDock'),
                      onClick: () => setDockOpenForSession(false),
                    }, '×')
                  )
                )
              ),
              expanded && state
                ? h('div', { className: 'lmcp-panel' },
                    h('div', { className: 'lmcp-tabs-bar' },
                      h('div', {
                        className: 'lmcp-sync-seg',
                        role: 'tablist',
                        'aria-label': t('tabListAria'),
                        onKeyDown: handleTabKeyDown,
                      },
                        h('button', {
                          id: tabId('chat'),
                          className: `lmcp-sync-seg-btn${safeActiveTab === 'chat' ? ' active' : ''}`,
                          type: 'button',
                          role: 'tab',
                          tabIndex: safeActiveTab === 'chat' ? 0 : -1,
                          'aria-selected': safeActiveTab === 'chat' ? 'true' : 'false',
                          'aria-controls': panelId('chat'),
                          onClick: () => setActiveTab('chat'),
                        }, info.isDivergedHere ? t('tabChatDiverged') : t('tabChat')),
                        h('button', {
                          id: tabId('sessions'),
                          className: `lmcp-sync-seg-btn${safeActiveTab === 'sessions' ? ' active' : ''}`,
                          type: 'button',
                          role: 'tab',
                          tabIndex: safeActiveTab === 'sessions' ? 0 : -1,
                          'aria-selected': safeActiveTab === 'sessions' ? 'true' : 'false',
                          'aria-controls': panelId('sessions'),
                          onClick: () => setActiveTab('sessions'),
                        }, info.exposedCount > 0 ? t('tabSessionsCount', { count: info.exposedCount }) : t('tabSessions')),
                        !navAvailable
                          ? h('button', {
                              id: tabId('settings'),
                              className: `lmcp-sync-seg-btn${safeActiveTab === 'settings' ? ' active' : ''}`,
                              type: 'button',
                              role: 'tab',
                              tabIndex: safeActiveTab === 'settings' ? 0 : -1,
                              'aria-selected': safeActiveTab === 'settings' ? 'true' : 'false',
                              'aria-controls': panelId('settings'),
                              onClick: () => setActiveTab('settings'),
                            }, t('tabSettings'))
                          : null
                      ),
                      h('div', { className: 'lmcp-tabs-right' },
                        h('span', { className: 'lmcp-meta' },
                          state.listening
                            ? t('mcpStatusShort', { port: state.port, count: state.toolCount || 0 })
                            : t('mcpStatusErrorShort', { port: state.port })
                        ),
                        navAvailable
                          ? h('button', {
                              className: 'lmcp-btn ghost',
                              type: 'button',
                              onClick: () => openPluginSettingsPage(),
                            }, t('openPluginSettings'))
                          : null
                      )
                    ),

                    safeActiveTab === 'chat'
                      ? h('div', {
                          id: panelId('chat'),
                          className: 'lmcp-section',
                          role: 'tabpanel',
                          'aria-labelledby': tabId('chat'),
                        },
                          info.pendingImageCount > 0
                            ? h('div', { className: 'lmcp-pending-images', role: 'status' },
                                h('span', { className: 'lmcp-dot accent' }),
                                t('pendingImages', { count: info.pendingImageCount })
                              )
                            : null,
                          h('div', { className: 'lmcp-chat-card' },
                            h('div', { className: 'lmcp-chat-info' },
                              h('div', { className: 'lmcp-chat-title', title: info.isBoundHere ? info.myBinding.chatUrl : '' },
                                info.isBoundHere
                                  ? (info.myBinding.title ? info.myBinding.title.replace(/\s*-\s*Google Gemini$/i, '') : t('browserBoundDefault'))
                                  : t('notBoundTitle')
                              ),
                              h('div', { className: 'lmcp-meta' },
                                info.isBoundHere
                                  ? t('webModelsCount', { count: info.modelCount, turns: info.myBinding.webTurnCount || 0 })
                                  : t('notBoundDesc', { count: info.modelCount })
                              )
                            ),
                            h('div', { className: 'lmcp-chat-actions' },
                              currentSessionId && info.isBoundHere
                                ? h('button', {
                                    className: 'lmcp-btn',
                                    type: 'button',
                                    disabled: ctrl.busy || info.browserBusy,
                                    title: t('syncWebTip'),
                                    onClick: () => handleSyncAction('pull'),
                                  }, t('syncWeb'))
                                : null,
                              h('button', {
                                className: 'lmcp-btn',
                                type: 'button',
                                disabled: ctrl.busy || info.browserBusy,
                                onClick: () => ctrl.runAction((f) => f.refreshCdpModels()),
                              }, t('refreshModels')),
                              currentSessionId && info.isBoundHere
                                ? h('button', {
                                    className: 'lmcp-btn ghost',
                                    type: 'button',
                                    disabled: ctrl.busy || info.browserBusy,
                                    title: t('newWebChatTip'),
                                    onClick: () => ctrl.runAction((f) => f.unbindCdpSession({ sessionId: currentSessionId })),
                                  }, t('newWebChat'))
                                : null
                            )
                          ),
                          info.isDivergedHere
                            ? h('div', { className: 'lmcp-diverge-banner', role: 'alert' },
                                h('div', null,
                                  info.divergenceInfo
                                    ? t('divergeBodyCounts', {
                                        dsh: info.divergenceInfo.dshAheadCount || 0,
                                        web: info.divergenceInfo.webAheadCount || 0,
                                      })
                                    : t('divergeBody')
                                ),
                                h('div', { className: 'lmcp-diverge-actions' },
                                  h('button', {
                                    className: 'lmcp-btn primary',
                                    type: 'button',
                                    disabled: ctrl.busy || info.browserBusy,
                                    onClick: () => handleSyncAction('merge'),
                                  }, t('divergeMerge')),
                                  h('button', {
                                    className: 'lmcp-btn',
                                    type: 'button',
                                    disabled: ctrl.busy || info.browserBusy,
                                    onClick: () => handleSyncAction('pull_only'),
                                  }, t('divergePullOnly')),
                                  h('button', {
                                    className: 'lmcp-btn ghost',
                                    type: 'button',
                                    disabled: ctrl.busy || info.browserBusy,
                                    onClick: () => handleSyncAction('rebind_fresh'),
                                  }, t('divergeRebindFresh'))
                                )
                              )
                            : null
                        )
                      : null,

                    safeActiveTab === 'sessions'
                      ? h('div', {
                          id: panelId('sessions'),
                          role: 'tabpanel',
                          'aria-labelledby': tabId('sessions'),
                        }, renderSessionsSection(ctrl, { currentSessionId, titleKey: 'activeSessionsTitle' }))
                      : null,

                    !navAvailable && safeActiveTab === 'settings'
                      ? h('div', {
                          id: panelId('settings'),
                          role: 'tabpanel',
                          'aria-labelledby': tabId('settings'),
                        }, h(GlobalSettingsRows, { ctrl, includeAdvanced: false }))
                      : null
                  )
                : null
            )
          );
        }

        function BridgeDockWidget(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(BridgeDockWidgetInner, props)
          );
        }

        // ---- Slot 3: Plugins Bundle Config Page ----
        function PluginBundleConfigPageInner() {
          const ctrl = useBridgeController('normal');
          const t = ctrl.t;
          const state = ctrl.state;
          const info = deriveCdpStatus(state, '');

          let card1Desc = t('checkingStatus');
          if (state) {
            if (info.browserConnected) {
              card1Desc = info.models.length > 0
                ? t('configCard1DescConnected', { url: (info.cdpInfo && info.cdpInfo.cdpUrl) || '', count: info.models.length })
                : t('configCard1DescNoModels', { url: (info.cdpInfo && info.cdpInfo.cdpUrl) || '' });
            } else if (info.browserNeedsLogin) {
              card1Desc = t('configCard1DescNeedsLogin');
            } else {
              card1Desc = t('configCard1DescDisconnected');
            }
          }

          return h('div', { className: 'lmcp-config-page', 'aria-label': t('configPageAria') },
            renderNoticeBar(ctrl),

            // Card 1: Browser & Web Models
            h('div', { className: 'lmcp-config-card' },
              renderProgressBar(ctrl.busy),
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' },
                    h('span', { className: `lmcp-dot ${info.browserBusy ? 'pulse' : (info.browserConnected ? 'ok' : (info.browserNeedsLogin ? 'warn' : ''))}` }),
                    t('configCard1Title')
                  ),
                  h('div', { className: 'lmcp-config-card-desc' }, card1Desc)
                ),
                h('div', { className: 'lmcp-dock-right' },
                  !state
                    ? null
                    : (info.browserConnected
                        ? h('button', {
                            className: `lmcp-status-chip${info.browserBusy ? ' busy' : ''}`,
                            type: 'button',
                            disabled: ctrl.busy,
                            onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                          },
                            h('span', { className: `lmcp-dot ${info.browserBusy ? 'pulse' : 'ok'}` }),
                            info.browserBusy ? t('chipGenerating') : t('chipConnectedLong')
                          )
                        : (info.browserNeedsLogin
                            ? h('button', {
                                className: 'lmcp-status-chip warn',
                                type: 'button',
                                disabled: ctrl.busy,
                                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                              }, t('chipLoginLong'))
                            : h('button', {
                                className: 'lmcp-btn primary',
                                type: 'button',
                                disabled: ctrl.busy,
                                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                              }, t('launchBrowser')))),
                  h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    disabled: ctrl.busy || info.browserBusy || !state,
                    onClick: () => ctrl.runAction((f) => f.refreshCdpModels()),
                  }, t('refreshModels'))
                )
              ),
              info.models.length > 0
                ? h('div', { className: 'lmcp-model-chips' },
                    info.models.map((m) => h('span', {
                      key: m.label,
                      className: `lmcp-model-chip${m.selected ? ' current' : ''}`,
                      title: m.description || m.label,
                    }, m.label, m.selected ? ` · ${t('webModelCurrent')}` : ''))
                  )
                : null
            ),

            // Card 2: Auxiliary Routing, Tool Bridge MCP & Collapsed Advanced Settings
            h('div', { className: 'lmcp-config-card' },
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' }, t('configCard2Title')),
                  h('div', { className: 'lmcp-config-card-desc' }, t('configCard2Desc'))
                )
              ),
              h(GlobalSettingsRows, { ctrl, includeAdvanced: true })
            ),

            // Card 3: Active Bridged Sessions & Recent Tool Calls (shared renderer)
            h('div', { className: 'lmcp-config-card' },
              renderSessionsSection(ctrl, {
                currentSessionId: '',
                titleKey: 'configSessionsTitle',
                description: t('configSessionsDesc'),
              })
            )
          );
        }

        function PluginBundleConfigPage(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(PluginBundleConfigPageInner, props)
          );
        }

        // ---- Slot 4: Slimmed Settings → Models Footer Card ----
        function ModelsFooterCardInner() {
          const ctrl = useBridgeController('normal');
          const t = ctrl.t;
          const state = ctrl.state;
          const info = deriveCdpStatus(state, '');
          const currentModel = info.models.find((m) => m.selected);
          const [showFallbackSettings, setShowFallbackSettings] = useState(false);
          const navAvailable = hasPluginNavigation();

          let desc = t('checkingStatus');
          if (state) {
            if (info.browserConnected) {
              desc = info.models.length > 0
                ? (currentModel
                  ? t('modelsCardDescConnectedCurrent', { count: info.models.length, current: currentModel.label })
                  : t('modelsCardDescConnected', { count: info.models.length }))
                : t('modelsCardDescNoModels');
            } else if (info.browserNeedsLogin) {
              desc = t('modelsCardDescNeedsLogin');
            } else {
              desc = t('modelsCardDescDisconnected');
            }
          }

          return h('div', { className: 'lmcp-models-footer-wrap' },
            h('div', { className: 'lmcp-config-card', 'aria-label': t('modelsFooterAria') },
              renderProgressBar(ctrl.busy),
              h('div', { className: 'lmcp-config-card-head' },
                h('div', { className: 'lmcp-config-card-title-wrap' },
                  h('div', { className: 'lmcp-config-card-title' },
                    h('span', { className: `lmcp-dot ${info.browserBusy ? 'pulse' : (info.browserConnected ? 'ok' : (info.browserNeedsLogin ? 'warn' : ''))}` }),
                    t('shortTitle')
                  ),
                  h('div', { className: 'lmcp-config-card-desc' }, desc)
                ),
                h('div', { className: 'lmcp-dock-right' },
                  !state
                    ? null
                    : (info.browserConnected
                        ? h('button', {
                            className: `lmcp-status-chip${info.browserBusy ? ' busy' : ''}`,
                            type: 'button',
                            disabled: ctrl.busy,
                            onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                          },
                            h('span', { className: `lmcp-dot ${info.browserBusy ? 'pulse' : 'ok'}` }),
                            info.browserBusy ? t('chipGenerating') : t('chipConnected')
                          )
                        : (info.browserNeedsLogin
                            ? h('button', {
                                className: 'lmcp-status-chip warn',
                                type: 'button',
                                disabled: ctrl.busy,
                                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                              }, t('chipLogin'))
                            : h('button', {
                                className: 'lmcp-btn primary',
                                type: 'button',
                                disabled: ctrl.busy,
                                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                              }, t('launchBrowser')))),
                  h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    disabled: ctrl.busy || info.browserBusy || !state,
                    onClick: () => ctrl.runAction((f) => f.refreshCdpModels()),
                  }, t('refreshModels')),
                  h('button', {
                    className: 'lmcp-btn ghost',
                    type: 'button',
                    onClick: () => {
                      if (!openPluginSettingsPage()) {
                        setShowFallbackSettings((v) => !v);
                      }
                    },
                  }, navAvailable ? t('openModelsPluginSettings') : (showFallbackSettings ? t('hideInlineSettings') : t('openModelsPluginSettings')))
                )
              ),
              info.models.length > 0
                ? h('div', { className: 'lmcp-model-chips' },
                    info.models.map((m) => h('span', {
                      key: m.label,
                      className: `lmcp-model-chip${m.selected ? ' current' : ''}`,
                      title: m.description || m.label,
                    }, m.label, m.selected ? ` · ${t('webModelCurrent')}` : ''))
                  )
                : null,
              renderNoticeBar(ctrl),
              !navAvailable && showFallbackSettings
                ? h(React.Fragment, null,
                    h('div', { className: 'lmcp-config-divider' }),
                    h(GlobalSettingsRows, { ctrl, includeAdvanced: false })
                  )
                : null
            )
          );
        }

        function ModelsFooterCard(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(ModelsFooterCardInner, props)
          );
        }

        // ---- Slot 5: Native Plugins Detail Badge ----
        function PluginDetailBadgeInner(props) {
          const subject = props && props.subject;
          const isMatch = Boolean(
            subject
            && subject.kind === 'bundle'
            && subject.pkg
            && subject.pkg.name === PACKAGE_NAME
          );
          const ctrl = useBridgeController(isMatch ? 'slow' : null);
          if (!isMatch) return null;

          const t = ctrl.t;
          const state = ctrl.state;
          const info = deriveCdpStatus(state, '');

          let cls = 'lmcp-detail-badge';
          let dotCls = 'lmcp-dot';
          let text = t('badgeChecking');
          if (state) {
            if (info.browserBusy) {
              cls += ' busy';
              dotCls += ' pulse';
              text = t('badgeBusy');
            } else if (info.browserNeedsLogin) {
              cls += ' warn';
              dotCls += ' warn';
              text = t('badgeNeedsLogin');
            } else if (info.browserConnected) {
              cls += ' ok';
              dotCls += ' ok';
              text = info.modelCount > 0
                ? t('badgeConnectedModels', { count: info.modelCount })
                : t('badgeConnected');
            } else {
              text = t('badgeDisconnected');
            }
          }

          return h('span', { className: cls },
            h('span', { className: dotCls, 'aria-hidden': true }),
            text
          );
        }

        function PluginDetailBadge(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(PluginDetailBadgeInner, props)
          );
        }

        // ---- Slot 6: Native Bundle Activation Guidance Card ----
        function PluginActivationCardInner(props) {
          const ctrl = useBridgeController('normal');
          const t = ctrl.t;
          const onDismiss = props && typeof props.onDismiss === 'function' ? props.onDismiss : () => {};
          const onOpenDetails = props && typeof props.onOpenDetails === 'function' ? props.onOpenDetails : () => {};

          return h('div', { className: 'lmcp-activation-card' },
            renderProgressBar(ctrl.busy),
            h('div', { className: 'lmcp-activation-head' },
              h('span', { className: 'lmcp-dot accent', 'aria-hidden': true }),
              t('activationTitle')
            ),
            h('div', { className: 'lmcp-activation-desc' }, t('activationDesc')),
            renderNoticeBar(ctrl),
            h('div', { className: 'lmcp-activation-actions' },
              h('button', {
                className: 'lmcp-btn primary',
                type: 'button',
                disabled: ctrl.busy,
                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
              }, t('launchBrowser')),
              h('button', {
                className: 'lmcp-btn',
                type: 'button',
                onClick: () => onOpenDetails(),
              }, t('activationOpenSettings')),
              h('button', {
                className: 'lmcp-btn ghost',
                type: 'button',
                onClick: () => onDismiss(),
              }, t('activationDismiss'))
            )
          );
        }

        function PluginActivationCard(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(PluginActivationCardInner, props)
          );
        }

        // ---- Slot registrations ----
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'localmcp-session-bridge',
          order: 35,
          label: () => translate('pluginTitle'),
        }, BridgeDockWidget));

        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'localmcp-session-bridge-toggle',
          order: -2,
          label: () => translate('pluginTitle'),
        }, BridgeHeaderToggle));

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PACKAGE_NAME,
        }, PluginBundleConfigPage));

        ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: 'gemini-web-native',
          order: 20,
          label: () => translate('pluginTitle'),
        }, ModelsFooterCard));

        ctx.slots.inject('plugins.detail.badge', () => ctx.slots.register({
          name: 'plugins.detail.badge',
          id: 'gemini-web-status-badge',
          order: 10,
          label: () => translate('shortTitle'),
        }, PluginDetailBadge));

        ctx.slots.inject('plugins.bundle.activation', () => ctx.slots.register({
          name: 'plugins.bundle.activation',
          key: PACKAGE_NAME,
        }, PluginActivationCard));
      },
    };
  },
});
