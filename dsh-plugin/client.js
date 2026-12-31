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
      ['refreshCdpModels', true],
      ['focusCdpTab', true],
      ['unbindCdpSession', true],
      ['setAuxRouting', true],
      ['syncCdpSession', true],
      ['getCdpActivity', true],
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
        mcpStatusShort: '工具桥接正常 · {count} 工具',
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
        reasoningEffortLow: '低推理强度',
        reasoningEffortMedium: '中推理强度',
        reasoningEffortHigh: '高推理强度',
        modelCheckChecking: '正在核对当前模型与推理强度…',
        modelCheckModelMissing: '所选模型在 Gemini 网页端已不可用，请重新选择可用模型',
        modelCheckEffortMissing: '所选推理强度在 Gemini 网页端已不可用，请重选或改用默认',
        modelCheckLevelsRemoved: '该模型已无可选推理等级。请先选「跟随网页」，再切回该模型以恢复默认设置。',
        modelCheckEffortMissingAvailable: '所选推理强度已不可用，请改选{efforts}，或使用默认值',
        modelCheckBusy: '网页端正忙或有草稿，暂未核对当前选择，发送前会复核',
        modelCheckDeferred: '本轮沿用发送时的设置。下一轮提问前会核对新选择。',
        modelCheckLoadingTimeout: '新标签页的模型菜单尚未就绪。消息未发送，请等页面加载完成后在本会话重试。',
        modelCheckUnverified: '暂未确认网页端模型与推理强度，请确认网页正常后刷新模型重试。',
        modelCheckTabUnresponsive: '网页标签页可能已休眠或无响应，暂未核验当前模型与推理强度。请打开对话唤醒页面后再重试。',
        modelCheckNoLevels: '该模型当前没有可选推理强度，可直接使用',
        webModelsCount: '网页 {turns} 轮',
        notBoundDesc: '选 Gemini Web 模型发消息后自动 1:1 绑定 · 已发现 {count} 个模型',
        notBoundTitle: '当前会话尚未绑定网页对话',
        blankOnboarding: '启动独立浏览器并登录 Gemini，完成 @{name} 连接器配置后即可发送',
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
        headerBoundNativeStatus: '网页对话仍关联 · 可调用本会话工具',
        headerExposedStatus: '正在接入网页对话工具',
        headerNeedsLoginStatus: '等待登录 Gemini',
        headerDivergedStatus: '对话有分叉',
        headerBusyStatus: '网页生成中',
        boundNativeHint: '当前使用其他模型，但网页对话仍保持关联，Gemini 网页端仍可调用本会话工具。',
        dockBoundNativeStatus: '{title} · 网页对话仍关联',
        autoExposureHint: '用 Gemini Web 发出第一条消息后，工具随网页绑定自动接入。切换模型会保留绑定，删除会话或点「新开网页对话」会移出工具。',
        dormantCountHint: '另有 {count} 个休眠会话，仍可由网页端按历史绑定别名自动唤醒；超过 30 天无活动会自动解绑。',
        activeSessionsTitle: '活跃会话（{count}）',
        configSessionsTitle: '活跃的已绑定会话（{count}）',
        configSessionsDesc: '工具自动跟随网页对话绑定，无需手动接入或移出。多会话时网页端通过 dsh_session 选择目标，未带 dsh_session 且存在多个活跃会话时会要求显式指定。',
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
        emptySessions: '暂无活跃会话。在任意会话中选择 Gemini Web 模型并发送消息，绑定网页对话后会自动出现在这里。',
        recentCallsTitle: '近期工具调用',
        clearCalls: '清空',
        clearCallsNotice: '已清空记录',
        callRunning: '执行中…',
        justNow: '刚刚活跃',
        minutesAgo: '{count}分钟前',
        syncPulled: '已拉取 {count} 轮网页对话',
        syncDiverged: '检测到两端分叉，请选择处理方式',
        syncUpToDate: '两端对话已是最新',
        modelsSynced: '已更新模型列表，共 {count} 个。发送时会在目标标签页核对所选模型。',
        modelsUnverified: '暂时无法核实网页模型和推理等级，保留上次读取的列表。请在网页空闲后重试。',
        modelsNone: '未检测到网页模型，请确认已在浏览器登录 Gemini',
        launchNeedsLogin: '浏览器已打开，请在窗口中登录 Google / Gemini',
        launchAlreadyRunning: '已切到独立调试浏览器',
        launchReady: '独立调试浏览器已就绪',
        focusSuccess: '已切到对应网页对话',
        focusMissing: '当前会话尚未绑定网页对话',
        unbindDone: '已断开绑定，下次发消息将新开网页对话',
        settingsSaved: '配置已保存并生效',
        settingsSavedRestart: '配置已保存，插件正在应用新端口…',
        settingsSavedProfilePending: '已排队迁移，退出专用浏览器后开始',
        settingsSavedProfileMoving: '配置目录正在迁移中',
        settingsSavedProfileFailed: '迁移失败，已保留原目录',
        settingsSavedProfileMoved: '配置目录已迁移完成',
        settingsSavedProfileMovedSaved: '配置目录已迁移（跳过 {size} 缓存）',
        settingsSavedProfileCleanup: '已迁移，旧目录待清理',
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
        bridgeConnectorHint: '每次主会话发送都必须关联同名连接器（如 LocalMCP），请先通过公网 HTTPS 将下方地址与 Token 加入 Gemini 连接器',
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
        advancedDesc: '可调整等待时间、标签页自动清理、连接器和浏览器参数。两项等待时间均填 1 到 1440 之间的整数分钟，从下一轮生效。',
        advCdpUrl: 'CDP 调试地址',
        advCdpUrlHint: '留空使用插件默认地址',
        advMentionName: '连接器 @ 名称',
        advMentionNameHint: '例如 LocalMCP',
        advPort: 'MCP 监听端口',
        advPortLocked: '当前运行环境不支持在线修改端口',
        advChromeBin: 'Chrome 可执行路径',
        advChromeBinHint: '留空自动探测系统 Chrome',
        advProfileDir: '浏览器配置目录',
        advProfileDirHint: '须为本机绝对路径，且目标为空或不存在。留空恢复默认，修改后自动迁移。',
        advProfileDirActive: '当前生效',
        advProfileDirTarget: '目标',
        advProfileDirSource: '原目录',
        advProfileDirRemaining: '待清理',
        advProfileDirDefaultTag: '默认配置目录',
        advProfileSummaryPending: '待迁移',
        advProfileSummaryMoving: '迁移中',
        advProfileSummaryFailed: '迁移失败',
        advProfileSummaryCleanup: '待清理',
        advProfileMigrationPending: '退出专用浏览器后自动迁移',
        advProfileMigrationMoving: '正在迁移，完成后切换',
        advProfileMigrationMovingLocked: '迁移中暂不可修改路径',
        advProfileMigrationFailed: '迁移失败，仍使用原目录',
        advProfileMigrationMoved: '已迁移并生效',
        advProfileMigrationCleanupPending: '已迁移生效，旧目录待清理',
        advProfileMigrationSkippedDetail: '已跳过 {size} 可重建缓存',
        advProfileMigrationErrorLabel: '原因',
        advProfileMigrationErrorFallbackFailed: '请检查路径权限或磁盘空间后重试，或点击取消。',
        advProfileMigrationErrorFallbackCleanup: '旧目录未能自动删除，关闭占用程序后手动清理。',
        advProfileActionRetry: '重试迁移',
        advProfileActionCancel: '取消迁移',
        advSave: '保存高级设置',
        advReplyTimeout: '回复超时（分钟）',
        advReplyTimeoutHint: '默认 15 分钟。网页正在生成或回复有进展时会继续等待。',
        advPostToolTimeout: '工具后超时（分钟）',
        advPostToolTimeoutHint: '默认 10 分钟。工具返回后，网页空闲且没有新正文时开始计时。',
        advTimeoutInvalid: '请输入 1–1440 的整数分钟',
        advTabCleanupTitle: '标签页自动清理',
        advTabCleanupSummary: '标签页清理 {minutes} 分钟 · {max} 页',
        advTabCleanupSummaryOff: '标签页清理已关闭',
        advTabCleanupOffBadge: '已关闭',
        advTabIdleMinutes: '后台空闲回收（分钟）',
        advTabIdleMinutesHint: '默认 10 分钟，填 0 完全关闭自动回收。',
        advTabIdleMinutesOffHint: '自动回收已关闭，填 1–1440 可重新开启。',
        advTabIdleInvalid: '请输入 0–1440 的整数分钟',
        advMaxManagedTabs: '托管标签页软上限',
        advMaxManagedTabsHint: '默认 5 页。超过后优先清理最久未用、已空闲至少 1 分钟的页面。',
        advMaxManagedTabsOffHint: '关闭清理后，数量限制不生效。',
        advMaxTabsInvalid: '请输入 1–50 的整数',
        advTabCleanupTip: '每 30 秒检查一次，只清理插件自动打开的后台空闲页。确认刷新的是原对话后重新计时。在同一页切到其他对话后，即使切回也会保留该页。草稿和正在处理的页面会保留，数量可暂时超限。清理后保留绑定，下次发送可继续原对话。',
        advTabCleanupOffTip: '保存后将停止自动清理，已打开的对话页会保留。',
        waitStageWaiting: '等待回复',
        waitStageGenerating: '正在生成',
        waitStageAfterTool: '工具执行后等待',
        waitStageChecking: '检查回复',
        waitStopAction: '停止等待',
        waitStopTip: '仅停止本机接收，网页会保留，可用 DSH 停止按钮终止生成',
        syncWaitStopped: '已停止本机接收，网页内容保留',
        syncActionRecoverReply: '找回回复',
        syncReplyRecovered: '已找回回复',
        syncReplyPending: '暂无可接收回复',
        syncReplyPreview: '已找到回复，仅供预览',
        syncReplyPreviewTitle: '找回的网页回复预览',
        syncReplyPreviewHint: '本地已有其他消息或无法确认插入位置。以下回复仅供预览。',
        syncReplyPreviewExpand: '展开预览',
        syncReplyPreviewCollapse: '收起预览',
        syncDescRecoverable: '提问已确认送达，可直接找回网页迟到回复，或打开网页查看后再处理。',
        syncAlertRecoverable: '提问已确认，可找回网页回复',
        syncErrStaleConfirmation: '状态已变化，请重新查看后再操作',
        syncErrWaitNotActive: '当前没有可停止的等待',
        syncErrRecoveryUnavailable: '当前没有可找回的回复',
        syncReplyReceiving: '已开始重新接收网页回复',
        syncReplyPaused: '已暂停接收，网页内容保留',
        detachedPhaseWorking: '网页仍在工作',
        detachedPhaseChecking: '正在检查网页',
        detachedPhaseReceiving: '正在接收回复',
        detachedPhaseReady: '回复待找回',
        detachedPhaseStalled: '网页暂未推进',
        detachedPhaseUnknown: '网页状态不确定',
        detachedToolRunningNamed: '正在执行 {tool}',
        detachedToolRunningOne: '1 个工具执行中',
        detachedToolsRunningCount: '{count} 个工具执行中',
        detachedToolsSummaryCount: '{count} 个工具',
        detachedToolsSummaryFailed: '{count} 个工具 · {failed} 失败',
        detachedUnverifiedHint: '另有 {count} 项未核实活动',
        detachedUnverifiedTip: '来源未核实，未计入已验证工具列表',
        detachedActionResume: '重新接收',
        detachedActionViewProgress: '查看接收进展',
        detachedActionPause: '暂停接收',
        detachedActionDetails: '工具详情',
        detachedActionPreview: '预览回复',
        detachedMoreOptions: '更多安全选项',
        detachedUnknownManualHint: '请先打开网页核对原提问和回复。若网页还在生成或执行工具，请继续等待，避免重复发送。',
        detachedModalTitleReceiving: '正在接收网页回复',
        detachedModalTitleDetails: '网页回复与工具进展',
        detachedModalClose: '关闭',
        detachedModalCloseHint: '关闭此弹窗不会中断网页端生成。',
        detachedModalLivePreviewLabel: '实时预览（只读）',
        detachedModalWaitingText: '正在等待网页输出正文…',
        detachedModalReadyHint: '网页回复已完成，可找回至当前对话。',
        detachedModalReadOnlyHint: '网页回复已完成。当前无法确认写入位置，仅供预览。',
        detachedModalPausedHint: '已暂停接收，当前仅展示最近一次已核对的状态。',
        detachedModalToolsTitle: '已验证工具调用',
        detachedModalToolsEmpty: '暂无已验证的工具调用',
        detachedModalTruncated: '另有 {count} 条较早记录未显示',
        detachedModalLoading: '正在加载…',
        detachedActivityLoadFailed: '未能读取网页进展，请稍后重试',
        detachedCallStatusRunning: '执行中',
        detachedCallStatusSuccess: '成功',
        detachedCallStatusFailed: '失败',
        detachedCallStatusUnknown: '未知',
        recoveredToolsSlotLabel: '已找回回复的工具记录',
        recoveredToolsToggleCount: '中断期间的工具调用 · {count} 次',
        recoveredToolsToggleFailed: '中断期间的工具调用 · {count} 次 · {failed} 次失败',
        recoveredToolsRegionAria: '已找回回复的工具调用记录',
        recoveredToolsEmpty: '暂无可展示的工具调用记录',
        recoveredToolsRetry: '重试',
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
        configCard2Desc: '每次主会话发送都必须在 Gemini 网页端关联 LocalMCP 连接器。完成配置后，聊天、上下文同步与工具调用才能正常工作。',
        badgeChecking: '检查中…',
        badgeConnectedModels: '已连接 · {count} 模型',
        badgeConnected: '已连接',
        badgeNeedsLogin: '等待登录',
        badgeBusy: '生成中',
        badgeDisconnected: '未连接',
        activationTitle: '已启用 Gemini Web Native',
        activationDesc: '启动独立调试浏览器登录 Gemini、刷新模型，并在 Gemini 连接器中配置 LocalMCP 后即可对话。',
        activationOpenSettings: '打开设置',
        activationDismiss: '知道了',
        dockRegionAria: 'DSH 原生 Gemini Web 会话面板',
        tabListAria: 'Gemini Web 会话面板标签',
        configPageAria: 'DSH 原生 Gemini Web 会话设置',
        modelsFooterAria: 'Gemini Web 模型设置',
        launchTooltip: '启动独立无弹窗调试浏览器',
        connectedTooltip: '调试浏览器已连接，点击检查或唤起',
        syncLabelInSync: '已同步',
        syncLabelChecking: '检查中…',
        syncLabelWebAhead: '网页有更新',
        syncLabelDshAhead: '待同步',
        syncLabelDiverged: '对话分叉',
        syncLabelHistoryEdited: '记录待核对',
        syncLabelIncomplete: '记录不完整',
        syncLabelDeliveryUnmatched: '上次提问待核对',
        syncLabelWebBusy: '网页正在回复',
        syncLabelUnavailable: '暂不可用',
        syncLabelTabUnresponsive: '标签页无响应',
        syncLabelModelUnverified: '模型待核验',
        syncLabelDeliveryUnknown: '投递待确认',
        syncLabelInterrupted: '已中断',
        syncLabelDraft: '网页草稿阻塞',
        syncLabelBusy: '处理中…',
        syncLabelImporting: '拉取中…',
        syncLabelSending: '发送中…',
        syncLabelGenerating: '生成中…',
        syncLabelCommitting: '写入中…',
        syncLabelUnknown: '状态未知',
        headerSyncWebAhead: '网页有新回复',
        headerSyncHistoryEdited: '网页记录待核对',
        headerSyncIncomplete: '同步记录不完整',
        headerSyncUnavailable: '网页对话暂不可用',
        headerSyncTabUnresponsive: '网页标签页无响应',
        headerSyncModelUnverified: '网页模型待核验',
        headerSyncDeliveryUnknown: '投递状态待确认',
        headerSyncInterrupted: '同步已中断',
        headerSyncDraft: '网页有未发草稿',
        headerSyncChecking: '正在检查同步',
        headerSyncImporting: '正在拉取网页记录',
        headerSyncSending: '正在发送至网页',
        headerSyncCommitting: '正在保存同步状态',
        syncAlertWebAhead: '网页端有新回复可拉取',
        syncAlertWebAheadCount: '网页端有 {count} 轮新回复可拉取',
        syncAlertHistoryEdited: '网页记录待核对',
        syncAlertHistoryEditedCount: '网页记录有 {count} 处不同，待核对',
        syncAlertIncomplete: '网页记录不完整，请打开确认或重试',
        syncAlertDeliveryUnmatched: '暂时无法在网页上确认上次提问',
        syncAlertWebBusy: '网页正在回复，完成后再检查',
        syncAlertUnavailable: '网页对话暂不可用',
        syncAlertTabUnresponsive: '标签页无响应。请打开对话，等页面加载完成后重新检查。',
        syncAlertModelUnverified: '暂时读不到网页模型。请打开对话，等页面加载完成后重新检查。',
        syncAlertDeliveryUnknown: '上条消息投递状态待确认，请先检查网页',
        syncAlertInterrupted: '上次同步或生成已中断',
        syncAlertDraft: '网页输入框有未发草稿，请先处理后再检查',
        syncAlertFirstDeliveryUnknown: '首次投递尚未确认，请在独立浏览器核对最近对话',
        syncActionPull: '拉取',
        syncActionInspect: '查看',
        syncActionResolve: '去处理',
        syncActionReview: '核对',
        syncActionRecheck: '重新检查',
        syncActionOpenWeb: '打开网页',
        syncActionOpenWebCheck: '打开网页检查',
        syncActionCompareWeb: '打开网页对照',
        syncActionOpenBrowser: '打开独立浏览器',
        tabChatAttention: '对话',
        tabChatAhead: '对话 · 有更新',
        syncDescWebAhead: '检测到网页端有新增对话，点击拉取可安全追加到当前会话。',
        syncDescWebAheadCount: '检测到网页端有 {count} 轮新增对话，点击拉取可安全追加到当前会话。',
        syncDescDshAhead: '当前会话有尚未发送至网页的上下文，下次使用 Gemini Web 发送时会自动同步。',
        syncDescDraft: '网页有未发送的文字、附件，或正在修改历史提问。请先处理草稿，完成或取消编辑，再点“重新检查”。',
        syncDescDiverged: 'DSH 与网页端均有新增内容。可保留 DSH 未投递上下文并将网页新增作为分叉追加，或另起新网页绑定。',
        syncDescDivergedCounts: 'DSH（+{dsh} 轮）与网页端（+{web} 轮）均有新增内容。可保留 DSH 未投递上下文并将网页新增作为分叉追加，或另起新网页绑定。',
        syncCalloutHistoryEdited: '先核对网页记录',
        syncCalloutHistoryEditedCount: '先核对网页记录（{count} 处不同）',
        syncDescHistoryEdited: '网页内容和上次同步时不同。确认后会保留 DSH 原记录并继续。',
        syncDescHistoryEditedCount: '网页内容和上次同步时有 {count} 处不同。确认后会保留 DSH 原记录并继续。',
        syncDescIncomplete: '暂时无法确认网页问答是否连续，已暂停自动合并。请核对缺失的提问或回复，等页面显示完整后再检查。',
        syncDescDeliveryUnmatched: '请核对网页末尾的提问。若提问只短暂出现过，解锁满一分钟后可自动复核。插件不会自动重发上次提问。仍无法匹配时，可保留此会话，另开对话继续。',
        syncDescWebBusy: '请等 Gemini 在网页上回复完毕后再检查。',
        syncQueueCheckHint: '检查通过后会继续发送排队中的输入。',
        syncDescUnavailable: '暂时无法读取或连接对应网页对话。请确认浏览器已启动、已登录且页面仍可访问。',
        syncDescTabUnresponsive: '发送时会自动尝试唤醒原标签页，必要时会切到该页一次。若仍无响应，点「打开对话」，等网页加载完成后点「重新检查」。',
        syncDescModelUnverified: '暂时读不到网页上的模型和推理等级。请打开对话，确认页面加载完成后刷新模型。',
        syncDescDeliveryUnknown: '无法确认上条消息是否已送达网页端。为避免重复发送，系统不会自动重发；请先打开网页确认后再解除锁定。',
        syncDescFirstDeliveryUnknown: '首次投递尚未确认，请在独立浏览器核对最近对话。为避免重复发送，系统不会自动重发；确认后再解除锁定或另起新绑定。',
        syncDescInterrupted: '上次同步或回复被中断。可重新检查网页状态或打开网页确认后再继续。',
        firstDeliveryUnconfirmedTitle: '首次投递尚未确认',
        firstDeliveryUnconfirmedDesc: '请在独立浏览器核对最近对话后再操作，切勿直接重复发送。',
        syncQueuedInputHint: '排队中的输入会在处理完成后自动发送；解锁或更换绑定不会。',
        syncQueuedInputHintNoAuto: '队列已暂停。请先检查网页状态。',
        syncQueueReady: '有输入等待发送，请重新检查以继续。',
        syncQueueResume: '检查并继续发送',
        syncRetryQueueSingleTitle: '1 条消息尚未发送',
        syncRetryQueueSingleHint: '请核对输入框上方的消息和附件，再点「检查并发送这条」或「继续发送队列」。重新检查只同步网页。',
        syncRetryQueueSingleBlockedHint: '1 条消息尚未发送。网页恢复后，请核对队列再确认发送。',
        syncRetryQueueSingleNoTokenHint: '1 条消息尚未发送。请重新检查，或在输入框上方核对后点「继续发送队列」。',
        syncRetryQueueMultiTitle: '{count} 条消息尚未发送',
        syncRetryQueueMultiHint: '队列中有 {count} 条消息，已暂停发送。请在输入框上方移除多余的消息，只保留想发的一条。也可以全部移除。',
        syncRetryQueueMultiCompact: '{count} 条消息未发，请在队列中只保留要发的一条',
        syncRetryQueueSingleCompact: '1 条消息未发，请核对内容和附件',
        syncRetryQueueSwitch: '请切回 Gemini Web 再发送队列中的消息。',
        syncRetryQueueUnbind: '请先发送或移除待确认的消息，再新开对话。',
        syncRetryQueueResumeOne: '检查并发送这条',
        syncRetryQueueResumeNotice: '已请求检查并发送这条输入',
        syncBtnMerge: '追加网页分叉',
        syncBtnMergeConfirm: '确认追加分叉？',
        syncBtnAcceptRevision: '确认更新',
        syncBtnAcceptRevisionSend: '确认并继续发送',
        syncBtnAcceptRevisionConfirm: '保留原记录并继续？',
        syncBtnRetryDelivery: '已检查，解除锁定',
        syncBtnRetryDeliveryConfirm: '确认已检查网页（不重发）？',
        syncBtnRebindFresh: '另起新绑定',
        syncBtnRebindFreshConfirm: '确认另起新网页绑定？',
        newWebChatConfirm: '确认断开并新开？',
        syncRevisionAccepted: '网页记录已确认，DSH 原历史已保留',
        syncDeliveryCleared: '已解除投递锁定（未自动重发消息）',
        syncMerged: '已将 {count} 轮网页新增作为分叉追加，保留了 DSH 上下文',
        syncMergedEmpty: '已处理分叉并保留 DSH 上下文',
        syncBusyNotice: '同步任务正在进行，请稍候再试',
        syncDshAheadNotice: '当前仅 DSH 有未投递上下文，下次发送会自动带入网页',
        syncStatusHistoryEdited: '网页记录有变化，请打开网页对照后确认更新',
        syncStatusDeliveryUnknown: '投递状态待确认，请先打开网页检查',
        syncStatusIncomplete: '网页记录不完整，请打开网页确认或重试',
        syncStatusDeliveryUnmatched: '本次检查仍未匹配到上次提问，已保留投递记录。',
        syncStatusWebBusy: '网页回复尚未结束，请稍后再检查。',
        syncStatusUnavailable: '网页对话暂不可用，请检查浏览器或登录状态',
        syncStatusTabUnresponsive: '标签页仍无响应。请打开对话，等网页加载完成后重新检查。',
        syncStatusModelUnverified: '暂未核验网页模型，请确认网页正常后刷新模型或重新检查',
        syncStatusInterrupted: '上次同步或回复已中断，请重新检查',
        syncStatusDraft: '网页输入框有未发草稿，请先去网页处理后再检查',
        syncRevBadge: '{count} 处不同',
        lastSyncedLabel: '同步于 {time}',
        webTurnsShort: '网页 {turns} 轮',
        dshTurnsShort: 'DSH {turns} 轮',
        dismissNotice: '关闭提示',
        connectorStatusOk: '@{name} 已关联',
        connectorStatusFailed: '@{name} 上次关联失败',
        connectorStatusUnknown: '@{name} 待核实',
        connectorGuideUnknown: '每次主会话发送都必须关联 @{name} 连接器，请确认已在 Gemini 网页端完成首次配置',
        connectorGuideFailed: '上次主会话未能关联 @{name} 连接器，请检查连接器配置、公网地址和 Token 后重试',
        connectorOpenSetup: '配置连接器',
        auxEffectiveFallback: '所选辅助模型（{configured}）已不可用，已自动回退至 {effective}',
        auxEffectiveUnavailable: '所选辅助模型（{configured}）已不可用，且当前没有可用的自动回退模型',
        auxModelMissingOption: '{target}（不可用）',
        followWebLabel: '跟随网页',
        modelDshSelection: 'DSH 选择',
        modelWebActual: '网页当前（上次读取）',
        modelWebUnverified: '未核实',
        modelWebUnverifiedTag: '待复核',
        followupTitle: '上次有未发送的补充内容',
        followupPendingTitle: '补充内容待核对',
        followupPendingCounts: '共 {inputs} 条输入、{images} 张图片，暂不重发',
        followupLifetime: '补发清单只保存在内存中。会话释放、解绑或重载插件后会清空。',
        followupSummaryBoth: '共 {inputs} 条输入与 {images} 张图片未发送，不会自动发送',
        followupSummaryInputs: '共 {inputs} 条输入未发送，不会自动发送',
        followupSummaryImages: '共 {images} 张图片未发送，不会自动发送',
        followupSummaryGeneric: '上次有未发送的补充内容，不会自动发送',
        followupArmedHint: '已选中，将在你下次发送消息时一并附上',
        followupVerifyFirstHint: '上次投递结果尚未核实，请先按上方提示核对网页记录后再决定是否补发',
        followupBtnArm: '下次发送时附上',
        followupBtnDisarm: '取消附上',
        followupBtnDiscard: '放弃补发',
        followupBtnDiscardConfirm: '确认放弃？',
        followupArmedNotice: '已设为下次发送时附上，不会自动发送',
        followupDisarmedNotice: '已取消下次发送时附上',
        followupDiscardedNotice: '已放弃未发送的补发内容',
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
        mcpStatusShort: 'Tool bridge ready · {count} tools',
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
        reasoningEffortLow: 'Low reasoning',
        reasoningEffortMedium: 'Medium reasoning',
        reasoningEffortHigh: 'High reasoning',
        modelCheckChecking: 'Verifying selected model and reasoning level…',
        modelCheckModelMissing: 'Selected model is no longer available on Gemini Web — please pick another model',
        modelCheckEffortMissing: 'Selected reasoning level is no longer available on Gemini Web — re-select or use default',
        modelCheckLevelsRemoved: 'This model no longer offers reasoning levels. Select Follow web, then switch back to this model to restore the default.',
        modelCheckEffortMissingAvailable: 'This reasoning level is unavailable. Choose from {efforts} or use the default.',
        modelCheckBusy: 'Gemini Web is busy or has a draft. We’ll check the selection before sending.',
        modelCheckDeferred: 'This reply keeps its original settings. We’ll check your new selection before the next question.',
        modelCheckLoadingTimeout: 'The model menu in the new tab is not ready. Nothing was sent. Wait for the page to load, then retry in this session.',
        modelCheckUnverified: 'Could not verify this selection on Gemini Web. Confirm the web page is ready, then refresh models to retry.',
        modelCheckTabUnresponsive: 'The web tab may be asleep or unresponsive, so the model and reasoning level could not be verified. Open the chat to wake it, then retry.',
        modelCheckNoLevels: 'This model currently has no selectable reasoning levels and can be used as-is',
        webModelsCount: '{turns} web turns',
        notBoundDesc: 'Select a Gemini Web model and send to bind 1:1 · {count} models discovered',
        notBoundTitle: 'Not bound to a web chat yet',
        blankOnboarding: 'Launch the dedicated browser, sign in to Gemini, and configure the @{name} connector before sending',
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
        headerBoundNativeStatus: 'Web chat still linked · tools available',
        headerExposedStatus: 'Linking web chat tools',
        headerNeedsLoginStatus: 'Waiting for Gemini sign-in',
        headerDivergedStatus: 'Conversation diverged',
        headerBusyStatus: 'Web generating',
        boundNativeHint: 'Another model is selected, but the web chat stays linked and Gemini Web can still use this session’s tools.',
        dockBoundNativeStatus: '{title} · web chat linked',
        autoExposureHint: 'Your first Gemini Web message links the session tools. Switching models keeps them linked. Delete the session or choose “New web chat” to disconnect them.',
        dormantCountHint: '{count} dormant session(s) remain callable by their historical alias and wake automatically when used; sessions with no activity for 30 days are unbound.',
        activeSessionsTitle: 'Active sessions ({count})',
        configSessionsTitle: 'Active bound sessions ({count})',
        configSessionsDesc: 'Tools follow the web chat binding automatically; there is nothing to attach or remove manually. With multiple sessions Gemini Web selects one via dsh_session, and an omitted dsh_session is rejected when several sessions are active.',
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
        emptySessions: 'No active sessions yet. Pick a Gemini Web model in any session and send a message; the bound session appears here automatically.',
        recentCallsTitle: 'Recent tool calls',
        clearCalls: 'Clear',
        clearCallsNotice: 'Cleared recent calls',
        callRunning: 'Running…',
        justNow: 'Just now',
        minutesAgo: '{count}m ago',
        syncPulled: 'Pulled {count} web turn(s)',
        syncDiverged: 'Conversation diverged — choose how to resolve',
        syncUpToDate: 'Already up to date',
        modelsSynced: 'Model list updated ({count}). We’ll check your selection in the target tab before sending.',
        modelsUnverified: 'Could not verify web models and reasoning levels. Showing the previous list. Retry when Gemini Web is idle.',
        modelsNone: 'No web models detected — sign in to Gemini in Chrome first',
        launchNeedsLogin: 'Browser opened — sign in to Google / Gemini in the window',
        launchAlreadyRunning: 'Switched to dedicated debug browser',
        launchReady: 'Dedicated debug browser is ready',
        focusSuccess: 'Switched to bound web chat',
        focusMissing: 'This session is not bound to a web chat yet',
        unbindDone: 'Unbound — the next message will open a new web chat',
        settingsSaved: 'Settings saved and applied',
        settingsSavedRestart: 'Settings saved — applying new port…',
        settingsSavedProfilePending: 'Migration queued until browser closes',
        settingsSavedProfileMoving: 'Profile migration in progress',
        settingsSavedProfileFailed: 'Migration failed. Original directory kept',
        settingsSavedProfileMoved: 'Profile directory migrated',
        settingsSavedProfileMovedSaved: 'Profile migrated (skipped {size} cache)',
        settingsSavedProfileCleanup: 'Migrated. Old directory pending cleanup',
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
        bridgeConnectorHint: 'Every main session turn must link a matching connector (e.g. LocalMCP). Expose the URL and token below over HTTPS and add it to Gemini Connectors first.',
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
        advancedDesc: 'Adjust wait times, automatic tab cleanup, the connector and browser settings. Each timeout takes a whole number of minutes from 1 to 1440 and applies to the next turn.',
        advCdpUrl: 'CDP endpoint URL',
        advCdpUrlHint: 'Leave empty for default',
        advMentionName: 'Connector @ mention',
        advMentionNameHint: 'e.g. LocalMCP',
        advPort: 'MCP listen port',
        advPortLocked: 'Port cannot be changed live in this runtime',
        advChromeBin: 'Chrome executable path',
        advChromeBinHint: 'Leave empty to auto-detect',
        advProfileDir: 'Chrome profile directory',
        advProfileDirHint: 'Must be a local absolute path that is empty or does not exist. Leave empty for default. Changes migrate automatically.',
        advProfileDirActive: 'Active',
        advProfileDirTarget: 'Target',
        advProfileDirSource: 'Previous',
        advProfileDirRemaining: 'Remaining',
        advProfileDirDefaultTag: 'Default profile',
        advProfileSummaryPending: 'Pending',
        advProfileSummaryMoving: 'Moving',
        advProfileSummaryFailed: 'Failed',
        advProfileSummaryCleanup: 'Cleanup pending',
        advProfileMigrationPending: 'Migrates after the dedicated browser closes',
        advProfileMigrationMoving: 'Migrating. Switches when done',
        advProfileMigrationMovingLocked: 'Path locked during migration',
        advProfileMigrationFailed: 'Migration failed. Active directory unchanged',
        advProfileMigrationMoved: 'Migrated and active',
        advProfileMigrationCleanupPending: 'Migrated and active. Old directory pending cleanup',
        advProfileMigrationSkippedDetail: 'Skipped {size} rebuildable cache',
        advProfileMigrationErrorLabel: 'Error',
        advProfileMigrationErrorFallbackFailed: 'Check path permissions or disk space, then retry or cancel.',
        advProfileMigrationErrorFallbackCleanup: 'Old directory could not be removed. Close apps using it and delete manually.',
        advProfileActionRetry: 'Retry',
        advProfileActionCancel: 'Cancel',
        advSave: 'Save settings',
        advReplyTimeout: 'Reply timeout (minutes)',
        advReplyTimeoutHint: 'Defaults to 15 minutes. Active generation or new content extends the wait.',
        advPostToolTimeout: 'Post-tool timeout (minutes)',
        advPostToolTimeoutHint: 'Defaults to 10 minutes. Starts when the page is idle with no new text after a tool returns.',
        advTimeoutInvalid: 'Enter an integer from 1 to 1440 minutes',
        advTabCleanupTitle: 'Automatic tab cleanup',
        advTabCleanupSummary: 'Tab cleanup {minutes}m · {max} tabs',
        advTabCleanupSummaryOff: 'Tab cleanup off',
        advTabCleanupOffBadge: 'Off',
        advTabIdleMinutes: 'Idle tab cleanup (minutes)',
        advTabIdleMinutesHint: 'Defaults to 10 minutes. Set 0 to turn off auto-cleanup.',
        advTabIdleMinutesOffHint: 'Auto-cleanup is off. Enter 1–1440 to turn it back on.',
        advTabIdleInvalid: 'Enter an integer from 0 to 1440 minutes',
        advMaxManagedTabs: 'Soft limit for managed tabs',
        advMaxManagedTabsHint: 'Defaults to 5. Above this limit, the least recently used tabs close first after at least 1 idle minute.',
        advMaxManagedTabsOffHint: 'The limit is inactive when cleanup is off.',
        advMaxTabsInvalid: 'Enter an integer from 1 to 50',
        advTabCleanupTip: 'Every 30 seconds, the plugin checks idle background tabs it opened automatically. A verified reload restarts the timer. Switching chats in a tab keeps it open even if you switch back. Tabs with drafts or active requests stay open, so the count may temporarily exceed the limit. The next message reopens the same chat.',
        advTabCleanupOffTip: 'Save to stop automatic cleanup and keep the current chat tabs open.',
        waitStageWaiting: 'Waiting for reply',
        waitStageGenerating: 'Generating',
        waitStageAfterTool: 'Waiting after tool',
        waitStageChecking: 'Checking reply',
        waitStopAction: 'Stop waiting',
        waitStopTip: 'Stop waiting locally and keep Gemini running. Use DSH Stop to cancel generation.',
        syncWaitStopped: 'Stopped waiting locally. The web chat stays open.',
        syncActionRecoverReply: 'Recover reply',
        syncReplyRecovered: 'Reply recovered',
        syncReplyPending: 'No reply ready yet',
        syncReplyPreview: 'Reply available for preview only',
        syncReplyPreviewTitle: 'Recovered web reply preview',
        syncReplyPreviewHint: 'The conversation has moved on or the reply position is uncertain. This preview is read-only.',
        syncReplyPreviewExpand: 'Show preview',
        syncReplyPreviewCollapse: 'Hide preview',
        syncDescRecoverable: 'Prompt delivery is confirmed. Recover a late web reply directly, or check the web chat first.',
        syncAlertRecoverable: 'Prompt confirmed, late web reply can be recovered',
        syncErrStaleConfirmation: 'State changed, please refresh and try again',
        syncErrWaitNotActive: 'No active wait to stop',
        syncErrRecoveryUnavailable: 'No recoverable reply right now',
        syncReplyReceiving: 'Resumed receiving web reply',
        syncReplyPaused: 'Paused receiving; web chat stays open',
        detachedPhaseWorking: 'Web still working',
        detachedPhaseChecking: 'Checking web',
        detachedPhaseReceiving: 'Receiving reply',
        detachedPhaseReady: 'Reply ready',
        detachedPhaseStalled: 'Web stalled',
        detachedPhaseUnknown: 'Web status uncertain',
        detachedToolRunningNamed: 'Running {tool}',
        detachedToolRunningOne: '1 tool running',
        detachedToolsRunningCount: '{count} tools running',
        detachedToolsSummaryCount: 'Tool calls · {count}',
        detachedToolsSummaryFailed: 'Tool calls · {count} · {failed} failed',
        detachedUnverifiedHint: 'Unverified calls · {count}',
        detachedUnverifiedTip: 'The source is unverified. These calls are excluded from the log.',
        detachedActionResume: 'Resume receiving',
        detachedActionViewProgress: 'View progress',
        detachedActionPause: 'Pause receiving',
        detachedActionDetails: 'Tool details',
        detachedActionPreview: 'Preview reply',
        detachedMoreOptions: 'More safe options',
        detachedUnknownManualHint: 'Check the original question and reply in the web chat. If generation or tool calls are still in progress, keep waiting to avoid sending twice.',
        detachedModalTitleReceiving: 'Receiving web reply',
        detachedModalTitleDetails: 'Web reply & tool activity',
        detachedModalClose: 'Close',
        detachedModalCloseHint: 'Closing this window does not stop generation on the web.',
        detachedModalLivePreviewLabel: 'Live preview (read-only)',
        detachedModalWaitingText: 'Waiting for web reply text…',
        detachedModalReadyHint: 'The web reply is finished and ready to recover into this chat.',
        detachedModalReadOnlyHint: 'The web reply is complete. Only a preview is available because the insertion point could not be verified.',
        detachedModalPausedHint: 'Receiving is paused. Showing the last verified snapshot.',
        detachedModalToolsTitle: 'Verified tool calls',
        detachedModalToolsEmpty: 'No verified tool calls yet',
        detachedModalTruncated: 'Earlier records omitted · {count}',
        detachedModalLoading: 'Loading…',
        detachedActivityLoadFailed: 'Could not load web activity. Try again later.',
        detachedCallStatusRunning: 'Running',
        detachedCallStatusSuccess: 'Succeeded',
        detachedCallStatusFailed: 'Failed',
        detachedCallStatusUnknown: 'Unknown',
        recoveredToolsSlotLabel: 'Recovered reply tool log',
        recoveredToolsToggleCount: 'Tool calls during interruption · {count}',
        recoveredToolsToggleFailed: 'Tool calls during interruption · {count} · {failed} failed',
        recoveredToolsRegionAria: 'Recovered reply tool call records',
        recoveredToolsEmpty: 'No tool call records available',
        recoveredToolsRetry: 'Retry',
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
        configCard2Desc: 'Every main session turn must link the LocalMCP connector on Gemini Web. Complete connector setup below for chat, sync, and tool calls to work.',
        badgeChecking: 'Checking…',
        badgeConnectedModels: 'Connected · {count} models',
        badgeConnected: 'Connected',
        badgeNeedsLogin: 'Sign in required',
        badgeBusy: 'Generating',
        badgeDisconnected: 'Disconnected',
        activationTitle: 'Gemini Web Native enabled',
        activationDesc: 'Launch the dedicated debug browser, sign in to Gemini, refresh models, and add the LocalMCP connector in Gemini before chatting.',
        activationOpenSettings: 'Open settings',
        activationDismiss: 'Got it',
        dockRegionAria: 'Gemini Web Native panel',
        tabListAria: 'Gemini Web panel tabs',
        configPageAria: 'Gemini Web Native settings',
        modelsFooterAria: 'Gemini Web model settings',
        launchTooltip: 'Launch dedicated debug browser window',
        connectedTooltip: 'Debug browser connected — click to focus',
        syncLabelInSync: 'In sync',
        syncLabelChecking: 'Checking…',
        syncLabelWebAhead: 'Web ahead',
        syncLabelDshAhead: 'DSH ahead',
        syncLabelDiverged: 'Diverged',
        syncLabelHistoryEdited: 'Review needed',
        syncLabelIncomplete: 'Incomplete',
        syncLabelDeliveryUnmatched: 'Check previous question',
        syncLabelWebBusy: 'Gemini Web is replying',
        syncLabelUnavailable: 'Unavailable',
        syncLabelTabUnresponsive: 'Tab unresponsive',
        syncLabelModelUnverified: 'Model unverified',
        syncLabelDeliveryUnknown: 'Delivery unknown',
        syncLabelInterrupted: 'Interrupted',
        syncLabelDraft: 'Web draft blocking',
        syncLabelBusy: 'Busy…',
        syncLabelImporting: 'Importing…',
        syncLabelSending: 'Sending…',
        syncLabelGenerating: 'Generating…',
        syncLabelCommitting: 'Committing…',
        syncLabelUnknown: 'Status unknown',
        headerSyncWebAhead: 'New replies on web',
        headerSyncHistoryEdited: 'Web record needs review',
        headerSyncIncomplete: 'Incomplete sync',
        headerSyncUnavailable: 'Web chat unavailable',
        headerSyncTabUnresponsive: 'Web tab unresponsive',
        headerSyncModelUnverified: 'Web model unverified',
        headerSyncDeliveryUnknown: 'Delivery unknown',
        headerSyncInterrupted: 'Sync interrupted',
        headerSyncDraft: 'Unsent web draft',
        headerSyncChecking: 'Checking sync',
        headerSyncImporting: 'Importing web replies',
        headerSyncSending: 'Sending to web',
        headerSyncCommitting: 'Saving sync state',
        syncAlertWebAhead: 'New Gemini Web replies available',
        syncAlertWebAheadCount: '{count} new Gemini Web turn(s) available',
        syncAlertHistoryEdited: 'Web record needs review',
        syncAlertHistoryEditedCount: '{count} differences on the web record',
        syncAlertIncomplete: 'Web chat record is incomplete',
        syncAlertDeliveryUnmatched: 'Previous question not yet matched on Gemini Web',
        syncAlertWebBusy: 'Gemini Web is replying. Recheck when it finishes.',
        syncAlertUnavailable: 'Web chat is currently unavailable',
        syncAlertTabUnresponsive: 'Web tab may be asleep or unresponsive — open the chat to wake it, then recheck',
        syncAlertModelUnverified: 'Could not verify the web model — open the chat to confirm the page, then recheck',
        syncAlertDeliveryUnknown: 'Last delivery is uncertain — check web first',
        syncAlertInterrupted: 'Previous sync or reply was interrupted',
        syncAlertDraft: 'Unsent draft on Gemini Web — handle it, then recheck',
        syncAlertFirstDeliveryUnknown: 'First delivery unconfirmed — check recent chats in dedicated browser',
        syncActionPull: 'Pull',
        syncActionInspect: 'Inspect',
        syncActionResolve: 'Resolve',
        syncActionReview: 'Review',
        syncActionRecheck: 'Recheck',
        syncActionOpenWeb: 'Open web',
        syncActionOpenWebCheck: 'Check web chat',
        syncActionCompareWeb: 'Compare on web',
        syncActionOpenBrowser: 'Open browser',
        tabChatAttention: 'Chat',
        tabChatAhead: 'Chat · Updates',
        syncDescWebAhead: 'New messages were added on Gemini Web. Pull to safely append them here.',
        syncDescWebAheadCount: '{count} new turn(s) were added on Gemini Web. Pull to safely append them here.',
        syncDescDshAhead: 'This session has unsynced local turns that will carry over on the next Gemini Web message.',
        syncDescDraft: 'Gemini Web has unsent text, attachments or an edit in progress. Check the draft and finish or cancel any edits, then select Recheck.',
        syncDescDiverged: 'Both DSH and Gemini Web have new turns. Append web additions as a fork while keeping DSH context, or start a fresh binding.',
        syncDescDivergedCounts: 'Both DSH (+{dsh}) and Gemini Web (+{web}) have new turns. Append web additions as a fork while keeping DSH context, or start a fresh binding.',
        syncCalloutHistoryEdited: 'Review web record first',
        syncCalloutHistoryEditedCount: 'Review web record first ({count} differences)',
        syncDescHistoryEdited: 'Web content differs from the last sync. Confirming keeps the original DSH history and continues.',
        syncDescHistoryEditedCount: 'Web content differs from the last sync in {count} places. Confirming keeps the original DSH history and continues.',
        syncDescIncomplete: 'The web chat transcript looks incomplete. Automatic merging is paused — recheck or inspect the web chat.',
        syncDescDeliveryUnmatched: 'Check the last question on the web. If it appeared only briefly, automatic checks can resolve it a minute after unlocking. The previous question won’t be resent automatically. If it stays unmatched, you can keep this session and start another.',
        syncDescWebBusy: 'Wait for Gemini to finish replying on the web, then recheck.',
        syncQueueCheckHint: 'A successful check will send the queued input.',
        syncDescUnavailable: 'The bound web chat is currently unavailable. Verify the browser is running, signed in, and the chat is accessible.',
        syncDescTabUnresponsive: 'When you send, the plugin tries to wake the original tab and may bring it to the front once. If it still doesn’t respond, select Open chat, wait for the page to load, then select Recheck.',
        syncDescModelUnverified: 'Could not read the model and reasoning level. Open the chat and refresh models once the page has loaded.',
        syncDescDeliveryUnknown: 'It is unclear whether the last message reached Gemini Web. It will not be auto-resent — check the web chat first, then unlock.',
        syncDescFirstDeliveryUnknown: 'First delivery is unconfirmed — check recent chats in the dedicated browser. It will not be auto-resent; verify first, then unlock or start a new binding.',
        syncDescInterrupted: 'The last sync or reply was interrupted. Recheck sync status or open the web chat before continuing.',
        firstDeliveryUnconfirmedTitle: 'First delivery unconfirmed',
        firstDeliveryUnconfirmedDesc: 'Check recent chats in the dedicated browser before retrying — do not send again blindly.',
        syncQueuedInputHint: 'Queued input pending: it will resume after this is resolved; unlock or new binding will not auto-send.',
        syncQueuedInputHintNoAuto: 'Queued input is paused and will not auto-send. Complete the check below before continuing.',
        syncQueueReady: 'Input is waiting. Recheck to continue sending.',
        syncQueueResume: 'Recheck and send',
        syncRetryQueueSingleTitle: '1 unsent message',
        syncRetryQueueSingleHint: 'Review the message and attachments above the composer, then select Check and send this one or Resume queue. Recheck only syncs the chat.',
        syncRetryQueueSingleBlockedHint: '1 message remains unsent. Review it once the page is ready.',
        syncRetryQueueSingleNoTokenHint: '1 unsent message. Select Recheck, or review the queue and select Resume queue.',
        syncRetryQueueMultiTitle: '{count} unsent messages',
        syncRetryQueueMultiHint: 'Sending is paused for {count} messages. In the queue above the composer, keep only the one you want to send or remove them all.',
        syncRetryQueueMultiCompact: '{count} messages paused. Keep only the one you want to send.',
        syncRetryQueueSingleCompact: '1 unsent message. Review the text and attachments.',
        syncRetryQueueSwitch: 'Switch back to Gemini Web to send the queued message.',
        syncRetryQueueUnbind: 'Send or remove pending messages before starting a new chat.',
        syncRetryQueueResumeOne: 'Check and send this one',
        syncRetryQueueResumeNotice: 'Requested check and send for this input',
        syncBtnMerge: 'Append web fork',
        syncBtnMergeConfirm: 'Confirm append fork?',
        syncBtnAcceptRevision: 'Confirm update',
        syncBtnAcceptRevisionSend: 'Confirm and send',
        syncBtnAcceptRevisionConfirm: 'Keep original history and continue?',
        syncBtnRetryDelivery: 'Checked, unlock',
        syncBtnRetryDeliveryConfirm: 'Confirm checked (no resend)?',
        syncBtnRebindFresh: 'New binding',
        syncBtnRebindFreshConfirm: 'Confirm new binding?',
        newWebChatConfirm: 'Confirm new chat?',
        syncRevisionAccepted: 'Web record confirmed; original DSH history kept',
        syncDeliveryCleared: 'Delivery lock cleared (message was not auto-resent)',
        syncMerged: 'Appended {count} web turn(s) as a fork; DSH context preserved',
        syncMergedEmpty: 'Divergence resolved; DSH context preserved',
        syncBusyNotice: 'Sync is in progress — please wait',
        syncDshAheadNotice: 'Only DSH has unsynced context; it will be sent on the next turn',
        syncStatusHistoryEdited: 'Web history changed. Compare on web before confirming the update.',
        syncStatusDeliveryUnknown: 'Delivery status uncertain — check the web chat first',
        syncStatusIncomplete: 'Web transcript incomplete — inspect the web chat or retry',
        syncStatusDeliveryUnmatched: 'The last check found no match. The delivery record is still saved.',
        syncStatusWebBusy: 'The reply is still in progress. Please check again later.',
        syncStatusUnavailable: 'Web chat unavailable — check browser connection and sign-in',
        syncStatusTabUnresponsive: 'Web tab may be asleep or unresponsive — open the chat to wake it, then recheck',
        syncStatusModelUnverified: 'Could not verify the web model — confirm the web page, then refresh models or recheck',
        syncStatusInterrupted: 'Previous sync or reply interrupted — please recheck',
        syncStatusDraft: 'Unsent draft on Gemini Web — handle it on the web, then recheck',
        syncRevBadge: '{count} differences',
        lastSyncedLabel: 'Synced {time}',
        webTurnsShort: '{turns} web turns',
        dshTurnsShort: '{turns} DSH turns',
        dismissNotice: 'Dismiss notice',
        connectorStatusOk: '@{name} linked',
        connectorStatusFailed: '@{name} link failed',
        connectorStatusUnknown: '@{name} unverified',
        connectorGuideUnknown: 'Every main session turn must link @{name}. Make sure the connector is set up on Gemini Web.',
        connectorGuideFailed: 'Last main turn failed to link @{name}. Check connector setup, public URL, and token before retrying.',
        connectorOpenSetup: 'Set up connector',
        auxEffectiveFallback: 'Selected auxiliary model ({configured}) is unavailable. Falling back to {effective}.',
        auxEffectiveUnavailable: 'Selected auxiliary model ({configured}) is unavailable, and no fallback model is currently available.',
        auxModelMissingOption: '{target} (unavailable)',
        followWebLabel: 'Follow web',
        modelDshSelection: 'DSH selection',
        modelWebActual: 'Web current (last read)',
        modelWebUnverified: 'Unverified',
        modelWebUnverifiedTag: 'Needs verification',
        followupTitle: 'Unsent follow-up pending',
        followupPendingTitle: 'Check follow-up delivery',
        followupPendingCounts: '{inputs} input(s) and {images} image(s). Resending is paused.',
        followupLifetime: 'The list is kept in memory until the session is released, the chat is unbound or the plugin reloads.',
        followupSummaryBoth: '{inputs} input(s) and {images} image(s) were not sent. Will not auto-send.',
        followupSummaryInputs: '{inputs} input(s) were not sent. Will not auto-send.',
        followupSummaryImages: '{images} image(s) were not sent. Will not auto-send.',
        followupSummaryGeneric: 'Previous follow-up content was not sent. Will not auto-send.',
        followupArmedHint: 'Armed — will be attached on your next send.',
        followupVerifyFirstHint: 'Previous delivery is unverified. Check the web chat above before attaching this follow-up.',
        followupBtnArm: 'Attach on next send',
        followupBtnDisarm: 'Cancel attach',
        followupBtnDiscard: 'Discard',
        followupBtnDiscardConfirm: 'Confirm discard?',
        followupArmedNotice: 'Armed for your next send (will not auto-send)',
        followupDisarmedNotice: 'Canceled attaching on next send',
        followupDiscardedNotice: 'Discarded unsent follow-up content',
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
        return 'value' in res ? res.value : res;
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

    function parseTimestampMs(val) {
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
      if (typeof val === 'string' && val.trim()) {
        const parsed = Date.parse(val);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
      }
      return 0;
    }

    function formatLastActive(ts, t) {
      const ms = parseTimestampMs(ts);
      if (!ms) return '';
      const now = Date.now();
      const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
      if (diffSec < 60) return t('justNow');
      if (diffSec < 3600) return t('minutesAgo', { count: Math.floor(diffSec / 60) });
      const d = new Date(ms);
      const cur = new Date(now);
      const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
      if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) {
        return hhmm;
      }
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
    }

    // ---- Sync V2 status metadata & bilingual message safety ----
    const SYNC_STATUS_META = Object.freeze({
      in_sync: { labelKey: 'syncLabelInSync', tone: 'ok', transient: false, attention: false, severity: 0 },
      draft: { labelKey: 'syncLabelDraft', tone: 'warn', headerKey: 'headerSyncDraft', transient: false, attention: true, severity: 4 },
      dsh_ahead: { labelKey: 'syncLabelDshAhead', tone: 'accent', transient: false, attention: false, severity: 1 },
      web_ahead: { labelKey: 'syncLabelWebAhead', tone: 'accent', headerKey: 'headerSyncWebAhead', transient: false, attention: false, severity: 2 },
      checking: { labelKey: 'syncLabelChecking', tone: 'busy', headerKey: 'headerSyncChecking', transient: true, attention: false, severity: 3 },
      importing: { labelKey: 'syncLabelImporting', tone: 'busy', headerKey: 'headerSyncImporting', transient: true, attention: false, severity: 3 },
      sending: { labelKey: 'syncLabelSending', tone: 'busy', headerKey: 'headerSyncSending', transient: true, attention: false, severity: 3 },
      generating: { labelKey: 'syncLabelGenerating', tone: 'busy', headerKey: 'headerBusyStatus', transient: true, attention: false, severity: 3 },
      committing: { labelKey: 'syncLabelCommitting', tone: 'busy', headerKey: 'headerSyncCommitting', transient: true, attention: false, severity: 3 },
      busy: { labelKey: 'syncLabelBusy', tone: 'busy', headerKey: 'headerBusyStatus', transient: true, attention: false, severity: 3 },
      interrupted: { labelKey: 'syncLabelInterrupted', tone: 'warn', headerKey: 'headerSyncInterrupted', transient: false, attention: true, severity: 4 },
      incomplete: { labelKey: 'syncLabelIncomplete', tone: 'warn', headerKey: 'headerSyncIncomplete', transient: false, attention: true, severity: 4 },
      delivery_unmatched: { labelKey: 'syncLabelDeliveryUnmatched', tone: 'warn', headerKey: 'syncAlertDeliveryUnmatched', transient: false, attention: true, severity: 4 },
      web_busy: { labelKey: 'syncLabelWebBusy', tone: 'warn', headerKey: 'syncLabelWebBusy', transient: false, attention: true, severity: 4 },
      model_unverified: { labelKey: 'syncLabelModelUnverified', tone: 'warn', headerKey: 'headerSyncModelUnverified', transient: false, attention: true, severity: 4 },
      history_edited: { labelKey: 'syncLabelHistoryEdited', tone: 'warn', headerKey: 'headerSyncHistoryEdited', transient: false, attention: true, severity: 5 },
      diverged: { labelKey: 'syncLabelDiverged', tone: 'warn', headerKey: 'headerDivergedStatus', transient: false, attention: true, severity: 5 },
      tab_unresponsive: { labelKey: 'syncLabelTabUnresponsive', tone: 'warn', headerKey: 'headerSyncTabUnresponsive', transient: false, attention: true, severity: 5 },
      delivery_unknown: { labelKey: 'syncLabelDeliveryUnknown', tone: 'warn', headerKey: 'headerSyncDeliveryUnknown', transient: false, attention: true, severity: 6 },
      unavailable: { labelKey: 'syncLabelUnavailable', tone: 'err', headerKey: 'headerSyncUnavailable', transient: false, attention: true, severity: 7 },
    });

    const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
    const DEFAULT_REPLY_TIMEOUT_MINUTES = 15;
    const DEFAULT_POST_TOOL_TIMEOUT_MINUTES = 10;
    const MIN_TIMEOUT_MINUTES = 1;
    const MAX_TIMEOUT_MINUTES = 1440;
    const DEFAULT_TAB_IDLE_MINUTES = 10;
    const MIN_TAB_IDLE_MINUTES = 0;
    const MAX_TAB_IDLE_MINUTES = 1440;
    const DEFAULT_MAX_MANAGED_TABS = 5;
    const MIN_MAX_MANAGED_TABS = 1;
    const MAX_MAX_MANAGED_TABS = 50;
    const WAIT_STAGE_LABEL_KEYS = Object.freeze({
      waiting: 'waitStageWaiting',
      generating: 'waitStageGenerating',
      after_tool: 'waitStageAfterTool',
      checking: 'waitStageChecking',
    });
    const SYNC_ERROR_LABEL_KEYS = Object.freeze({
      stale_confirmation: 'syncErrStaleConfirmation',
      wait_not_active: 'syncErrWaitNotActive',
      stale_wait: 'syncErrWaitNotActive',
      no_active_wait: 'syncErrWaitNotActive',
      recovery_unavailable: 'syncErrRecoveryUnavailable',
      cannot_recover: 'syncErrRecoveryUnavailable',
      reply_not_recoverable: 'syncErrRecoveryUnavailable',
    });

    function parseTimeoutMinutes(raw) {
      return parseIntInRange(raw, MIN_TIMEOUT_MINUTES, MAX_TIMEOUT_MINUTES);
    }

    function parseIntInRange(raw, min, max) {
      const str = raw === null || raw === undefined ? '' : String(raw).trim();
      if (!/^\d+$/.test(str)) return null;
      const num = Number(str);
      if (!Number.isInteger(num) || num < min || num > max) return null;
      return num;
    }

    const PROFILE_MIGRATION_STATUSES = new Set([
      'pending',
      'moving',
      'failed',
      'moved',
      'cleanup_pending',
    ]);

    function normalizeProfileMigration(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const status = typeof raw.status === 'string' ? raw.status.trim() : '';
      if (!PROFILE_MIGRATION_STATUSES.has(status)) return null;
      const from = typeof raw.from === 'string' ? raw.from.trim() : '';
      const to = typeof raw.to === 'string' ? raw.to.trim() : '';
      const requested = typeof raw.requested === 'string' ? raw.requested : '';
      const remaining = typeof raw.remaining === 'string' ? raw.remaining.trim() : '';
      const error = typeof raw.error === 'string' ? raw.error.trim() : '';
      const skippedBytesRaw = Number(raw.skippedBytes);
      const skippedBytes = Number.isFinite(skippedBytesRaw) && skippedBytesRaw > 0
        ? Math.floor(skippedBytesRaw)
        : 0;
      return { status, from, to, requested, remaining, error, skippedBytes };
    }

    function isProfileMigrationDraftStatus(migration) {
      return Boolean(
        migration
        && (migration.status === 'pending'
          || migration.status === 'moving'
          || migration.status === 'failed')
      );
    }

    function resolveProfileInputValue(rtSettings, migration) {
      if (isProfileMigrationDraftStatus(migration)) {
        return migration.requested;
      }
      return String((rtSettings && rtSettings.chromeProfileDir) || '');
    }

    function formatSkippedBytes(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n <= 0) return '';
      if (n < 1024) return `${Math.round(n)} B`;
      const units = ['KiB', 'MiB', 'GiB', 'TiB'];
      let value = n / 1024;
      let idx = 0;
      while (value >= 1024 && idx < units.length - 1) {
        value /= 1024;
        idx += 1;
      }
      const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
      return `${rounded} ${units[idx]}`;
    }

    function formatProfileMigrationFeedback(migration, t, restartPending) {
      if (!migration) return null;
      let result = null;
      const sizeText = formatSkippedBytes(migration.skippedBytes);
      switch (migration.status) {
        case 'pending':
          result = { msg: t('settingsSavedProfilePending'), tone: 'warn' };
          break;
        case 'moving':
          result = { msg: t('settingsSavedProfileMoving'), tone: 'info' };
          break;
        case 'failed':
          result = { msg: t('settingsSavedProfileFailed'), tone: 'err' };
          break;
        case 'moved':
          result = {
            msg: sizeText
              ? t('settingsSavedProfileMovedSaved', { size: sizeText })
              : t('settingsSavedProfileMoved'),
            tone: 'info',
          };
          break;
        case 'cleanup_pending':
          result = {
            msg: t('settingsSavedProfileCleanup'),
            tone: 'warn',
          };
          break;
        default:
          return null;
      }
      if (restartPending) {
        return { msg: `${result.msg.replace(/[.。]$/, '')} · ${t('settingsSavedRestart')}`, tone: result.tone };
      }
      return result;
    }

    function formatProfileMigrationError(rawError, status, activeLang, t) {
      if (!rawError) return '';
      const safe = pickLocalizedSyncMessage(rawError, activeLang);
      if (safe) return safe;
      if (status === 'cleanup_pending') return t('advProfileMigrationErrorFallbackCleanup');
      return t('advProfileMigrationErrorFallbackFailed');
    }

    const REASONING_EFFORT_LABEL_KEYS = {
      low: 'reasoningEffortLow',
      medium: 'reasoningEffortMedium',
      high: 'reasoningEffortHigh',
    };

    function getSelectedModelReasoningKey(model) {
      if (!model || !model.selected || typeof model.reasoningEffort !== 'string') return '';
      return Object.prototype.hasOwnProperty.call(REASONING_EFFORT_LABEL_KEYS, model.reasoningEffort)
        ? REASONING_EFFORT_LABEL_KEYS[model.reasoningEffort]
        : '';
    }

    function formatModelChipSuffix(model, t) {
      if (!model || !model.selected) return '';
      const effortKey = getSelectedModelReasoningKey(model);
      return effortKey
        ? ` · ${t('webModelCurrent')} · ${t(effortKey)}`
        : ` · ${t('webModelCurrent')}`;
    }

    function normalizeConnectorStatus(raw) {
      if (raw === 'ok' || raw === 'failed' || raw === 'unknown') return raw;
      return 'unknown';
    }

    function normalizeAuxTarget(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const provider = typeof raw.provider === 'string' ? raw.provider.trim() : '';
      const model = typeof raw.model === 'string' ? raw.model.trim() : '';
      if (!provider || !model) return null;
      return { provider, model };
    }

    function resolveAuxModelState(auxRouting, availableAuxModels, auxEffectiveTarget, autoAuxTarget) {
      const mode = (auxRouting && typeof auxRouting.mode === 'string' && auxRouting.mode) ? auxRouting.mode : 'auto';
      const configured = (auxRouting && typeof auxRouting.provider === 'string' && auxRouting.provider.trim()
        && typeof auxRouting.model === 'string' && auxRouting.model.trim())
        ? { provider: auxRouting.provider.trim(), model: auxRouting.model.trim() }
        : null;
      const list = Array.isArray(availableAuxModels) ? availableAuxModels : [];
      const configuredInList = Boolean(
        configured && list.some((m) => m && m.provider === configured.provider && m.model === configured.model)
      );
      const effective = normalizeAuxTarget(auxEffectiveTarget);
      const configuredLabel = configured ? `${configured.provider} / ${configured.model}` : '';
      const effectiveLabel = effective ? `${effective.provider} / ${effective.model}` : '';
      const autoLabel = effectiveLabel || (typeof autoAuxTarget === 'string' ? autoAuxTarget.trim() : '');
      const isMissing = Boolean(mode === 'model' && configured && !configuredInList);
      const isFallback = Boolean(
        isMissing || (
          mode === 'model'
          && configured
          && effective
          && (effective.provider !== configured.provider || effective.model !== configured.model)
        )
      );
      return {
        mode,
        configured,
        configuredLabel,
        configuredKey: configured ? `${configured.provider}::${configured.model}` : '',
        configuredInList,
        effective,
        effectiveLabel,
        autoLabel,
        isMissing,
        isFallback,
      };
    }

    function findUniqueSelectedWebModel(models) {
      if (!Array.isArray(models)) return null;
      const selected = models.filter((m) => m && m.selected === true);
      return selected.length === 1 ? selected[0] : null;
    }

    function normalizeFailedFollowup(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      if (!id) return null;
      const imageCount = Number.isFinite(Number(raw.imageCount)) ? Math.max(0, Math.floor(Number(raw.imageCount))) : 0;
      const inputCount = Number.isFinite(Number(raw.inputCount)) ? Math.max(0, Math.floor(Number(raw.inputCount))) : 0;
      return { id, imageCount, inputCount, armed: Boolean(raw.armed), blocked: Boolean(raw.blocked) };
    }

    function getFailedFollowupSummary(followup, t) {
      if (!followup) return '';
      if (followup.inputCount > 0 && followup.imageCount > 0) {
        return t('followupSummaryBoth', { inputs: followup.inputCount, images: followup.imageCount });
      }
      if (followup.inputCount > 0) return t('followupSummaryInputs', { inputs: followup.inputCount });
      if (followup.imageCount > 0) return t('followupSummaryImages', { images: followup.imageCount });
      return t('followupSummaryGeneric');
    }

    function getConnectorStatusView(status, mentionName, t) {
      const name = mentionName || 'LocalMCP';
      if (status === 'ok') return { badgeCls: 'ok', dotCls: 'ok', text: t('connectorStatusOk', { name }) };
      if (status === 'failed') return { badgeCls: 'err', dotCls: 'err', text: t('connectorStatusFailed', { name }) };
      return { badgeCls: 'warn', dotCls: 'warn', text: t('connectorStatusUnknown', { name }) };
    }

    function normalizeReasoningEffortValue(value) {
      return typeof value === 'string' ? value.trim() : '';
    }

    function readModelSelectionProjection(props) {
      try {
        if (!props || typeof props.useProjection !== 'function') return null;
        const ms = props.useProjection('modelSelection');
        return (ms && typeof ms === 'object') ? ms : null;
      } catch (_) {
        return null;
      }
    }

    function isGeminiModelFromSelection(ms) {
      return readActiveSelection(ms)?.provider === GEMINI_PROVIDER_ID;
    }

    function readActiveSelection(ms) {
      if (!ms || typeof ms !== 'object') return null;
      const active = ms.next ?? ms.current ?? ms.lastUsed;
      if (!active || typeof active !== 'object') return null;
      const provider = typeof active.provider === 'string' ? active.provider : '';
      const model = typeof active.model === 'string' ? active.model : '';
      const reasoningEffort = normalizeReasoningEffortValue(active.reasoningEffort);
      return { provider, model, reasoningEffort };
    }

    function resolveMatchingModelCheck(cdpInfo, sessionId, selection) {
      if (!cdpInfo || !sessionId || !selection) return null;
      if (selection.provider !== GEMINI_PROVIDER_ID || !selection.model) return null;
      const checks = cdpInfo.modelChecks;
      if (!checks || typeof checks !== 'object' || Array.isArray(checks)) return null;
      if (!Object.prototype.hasOwnProperty.call(checks, sessionId)) return null;
      const entry = checks[sessionId];
      if (!entry || typeof entry !== 'object') return null;
      const entryModel = typeof entry.model === 'string' ? entry.model : '';
      if (entryModel !== selection.model) return null;
      const entryEffort = normalizeReasoningEffortValue(entry.reasoningEffort);
      if (entryEffort !== selection.reasoningEffort) return null;
      const status = typeof entry.status === 'string' ? entry.status.trim() : '';
      if (!status || status === 'ok') return null;
      const rawEfforts = Array.isArray(entry.efforts) ? entry.efforts : [];
      const efforts = rawEfforts.filter(
        (lvl) => typeof lvl === 'string' && Object.prototype.hasOwnProperty.call(REASONING_EFFORT_LABEL_KEYS, lvl)
      );
      return {
        model: entryModel,
        reasoningEffort: entryEffort,
        status,
        efforts,
        levelsRemoved: Array.isArray(entry.efforts) && entry.efforts.length === 0,
      };
    }

    function formatModelCheckFeedback(check, t, lang = 'en') {
      if (!check || !check.status || check.status === 'ok') return null;
      switch (check.status) {
        case 'checking':
          return { status: check.status, text: t('modelCheckChecking'), tone: 'info', isAlert: false, canRefresh: false };
        case 'model_missing':
          return { status: check.status, text: t('modelCheckModelMissing'), tone: 'err', isAlert: true, canRefresh: true };
        case 'effort_missing': {
          const sep = lang === 'zh' ? '、' : ', ';
          const effortLabels = check.efforts
            .map((lvl) => t(REASONING_EFFORT_LABEL_KEYS[lvl]))
            .filter(Boolean);
          const text = check.levelsRemoved ? t('modelCheckLevelsRemoved')
            : effortLabels.length > 0 ? t('modelCheckEffortMissingAvailable', { efforts: effortLabels.join(sep) })
              : t('modelCheckEffortMissing');
          return { status: check.status, text, tone: 'err', isAlert: true, canRefresh: true };
        }
        case 'busy':
          return { status: check.status, text: t('modelCheckBusy'), tone: 'warn', isAlert: false, canRefresh: false };
        case 'deferred':
          return { status: check.status, text: t('modelCheckDeferred'), tone: 'info', isAlert: false, canRefresh: false };
        case 'loading_timeout':
          return { status: check.status, text: t('modelCheckLoadingTimeout'), tone: 'warn', isAlert: false, canRefresh: false };
        case 'unverified':
          return { status: check.status, text: t('modelCheckUnverified'), tone: 'warn', isAlert: false, canRefresh: true };
        case 'tab_unresponsive':
          return { status: check.status, text: t('modelCheckTabUnresponsive'), tone: 'warn', isAlert: false, canRefresh: false, canOpenChat: true };
        case 'no_levels':
          return { status: check.status, text: t('modelCheckNoLevels'), tone: 'info', isAlert: false, canRefresh: false };
        default:
          return null;
      }
    }

    function normalizeResponseWait(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      if (!id) return null;
      const startedAt = Number(raw.startedAt);
      const stage = typeof raw.stage === 'string' ? raw.stage.trim() : 'waiting';
      return {
        id,
        startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : 0,
        stage: Object.prototype.hasOwnProperty.call(WAIT_STAGE_LABEL_KEYS, stage) ? stage : 'waiting',
      };
    }

    function formatWaitElapsed(startedAt, nowMs = Date.now()) {
      const start = Number(startedAt);
      if (!Number.isFinite(start) || start <= 0) return '0:00';
      const totalSec = Math.max(0, Math.floor((nowMs - start) / 1000));
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      const pad2 = (n) => (n < 10 ? `0${n}` : String(n));
      if (hours > 0) return `${hours}:${pad2(mins)}:${pad2(secs)}`;
      return `${mins}:${pad2(secs)}`;
    }

    const DETACHED_PHASES = new Set(['working', 'checking', 'ready', 'unknown', 'stalled']);
    const ACTIVITY_CALL_STATUSES = new Set(['running', 'success', 'failed', 'unknown']);
    const DETACHED_CALL_STATUS_KEYS = Object.freeze({
      running: 'detachedCallStatusRunning',
      success: 'detachedCallStatusSuccess',
      failed: 'detachedCallStatusFailed',
      unknown: 'detachedCallStatusUnknown',
    });

    function toNonNegInt(val) {
      const n = Number(val);
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }

    function normalizeDetached(raw) {
      if (!raw || typeof raw !== 'object') return null;
      const rawPhase = typeof raw.phase === 'string' ? raw.phase.trim() : '';
      const phase = DETACHED_PHASES.has(rawPhase) ? rawPhase : 'unknown';
      return {
        phase,
        receiving: Boolean(raw.receiving),
        running: toNonNegInt(raw.running),
        tool: typeof raw.tool === 'string' ? raw.tool.trim() : '',
        count: toNonNegInt(raw.count),
        failed: toNonNegInt(raw.failed),
        unverified: toNonNegInt(raw.unverified),
      };
    }

    function selectRecoveredTools(state, sessionId, seq) {
      const records = state?.cdp?.bindings?.[sessionId]?.recoveredTools;
      if (!Array.isArray(records) || !Number.isInteger(seq) || seq < 0) return null;
      const record = records.find(r => r?.seq === seq);
      if (typeof record?.id !== 'string' || !record.id.trim() || !toNonNegInt(record.count)) return null;
      return { id: record.id, count: toNonNegInt(record.count), failed: toNonNegInt(record.failed) };
    }

    function normalizeCdpActivity(raw) {
      if (!raw || typeof raw !== 'object' || raw.ok === false) return null;
      const rawPhase = typeof raw.phase === 'string' ? raw.phase.trim() : '';
      const phase = DETACHED_PHASES.has(rawPhase) ? rawPhase : 'unknown';
      const receiving = Boolean(raw.receiving);
      const rawCalls = Array.isArray(raw.calls) ? raw.calls : [];
      const calls = [];
      for (let i = 0; i < rawCalls.length; i += 1) {
        const c = rawCalls[i];
        if (!c || typeof c !== 'object') continue;
        const statusRaw = typeof c.status === 'string' ? c.status.trim() : '';
        const startedAt = Number(c.startedAt);
        const dur = c.durationMs !== undefined && c.durationMs !== null ? Number(c.durationMs) : NaN;
        calls.push({
          id: typeof c.id === 'string' && c.id.trim() ? c.id.trim() : `call-${i}`,
          name: typeof c.name === 'string' && c.name.trim() ? c.name.trim() : 'tool',
          status: ACTIVITY_CALL_STATUSES.has(statusRaw) ? statusRaw : 'unknown',
          startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : 0,
          durationMs: Number.isFinite(dur) && dur >= 0 ? dur : null,
          _idx: i,
        });
      }
      calls.sort((a, b) => {
        if (a.startedAt && b.startedAt && a.startedAt !== b.startedAt) return a.startedAt - b.startedAt;
        if (a.startedAt && !b.startedAt) return -1;
        if (!a.startedAt && b.startedAt) return 1;
        return a._idx - b._idx;
      });
      return {
        phase,
        receiving,
        replyText: receiving && typeof raw.replyText === 'string' ? raw.replyText : '',
        calls: calls.map(({ _idx, ...rest }) => rest),
        truncated: toNonNegInt(raw.truncated),
        unverified: toNonNegInt(raw.unverified),
      };
    }

    function formatDetachedDuration(durationMs) {
      const ms = Number(durationMs);
      if (!Number.isFinite(ms) || ms < 0) return '';
      if (ms < 1000) return `${Math.round(ms)}ms`;
      if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
      const mins = Math.floor(ms / 60000);
      const secs = Math.floor((ms % 60000) / 1000);
      return `${mins}m ${secs}s`;
    }

    function formatActivityTime(ts) {
      const ms = parseTimestampMs(ts);
      if (!ms) return '';
      const d = new Date(ms);
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    }

    function isAnyBindingDetachedActive(cdpInfo) {
      if (!cdpInfo || !cdpInfo.bindings || typeof cdpInfo.bindings !== 'object') return false;
      for (const b of Object.values(cdpInfo.bindings)) {
        const d = normalizeDetached(b && b.detached);
        if (d && (d.phase === 'working' || d.phase === 'checking')) return true;
      }
      return false;
    }

    function getDetachedPhaseVisual(detached) {
      if (!detached) return { dotCls: 'lmcp-dot', headerDotCls: 'lmcp-header-dot', stripCls: 'info-strip', headerKey: 'detachedPhaseWorking', isAlert: false };
      if (detached.phase === 'ready') return { dotCls: 'lmcp-dot ok', headerDotCls: 'lmcp-header-dot accent', stripCls: 'info-strip', headerKey: 'detachedPhaseReady', isAlert: false };
      if (detached.phase === 'stalled' || detached.phase === 'unknown') {
        return { dotCls: 'lmcp-dot warn', headerDotCls: 'lmcp-header-dot warn', stripCls: 'warn-strip', headerKey: detached.phase === 'stalled' ? 'detachedPhaseStalled' : 'detachedPhaseUnknown', isAlert: true };
      }
      if (detached.phase === 'checking') return { dotCls: 'lmcp-dot pulse', headerDotCls: 'lmcp-header-dot busy', stripCls: 'info-strip', headerKey: 'detachedPhaseChecking', isAlert: false };
      return { dotCls: 'lmcp-dot pulse', headerDotCls: 'lmcp-header-dot busy', stripCls: 'info-strip', headerKey: detached.receiving ? 'detachedPhaseReceiving' : 'detachedPhaseWorking', isAlert: false };
    }

    function buildDetachedSummaryText(detached, t) {
      if (!detached) return '';
      let prefix = t('detachedPhaseUnknown');
      if (detached.phase === 'ready') prefix = t('detachedPhaseReady');
      else if (detached.phase === 'checking') prefix = t('detachedPhaseChecking');
      else if (detached.phase === 'stalled') prefix = t('detachedPhaseStalled');
      else if (detached.phase === 'working') {
        prefix = t(detached.receiving ? 'detachedPhaseReceiving' : 'detachedPhaseWorking');
      }
      let toolPart = '';
      if (detached.running > 1) {
        toolPart = t('detachedToolsRunningCount', { count: detached.running });
      } else if (detached.running === 1 && detached.tool) {
        toolPart = t('detachedToolRunningNamed', { tool: detached.tool });
      } else if (detached.running === 1) {
        toolPart = t('detachedToolRunningOne');
      } else if (detached.count > 0 && detached.failed > 0) {
        toolPart = t('detachedToolsSummaryFailed', { count: detached.count, failed: detached.failed });
      } else if (detached.count > 0) {
        toolPart = t('detachedToolsSummaryCount', { count: detached.count });
      }
      return toolPart ? `${prefix} · ${toolPart}` : prefix;
    }

    function isAnyBindingWaiting(cdpInfo) {
      if (!cdpInfo || !cdpInfo.bindings || typeof cdpInfo.bindings !== 'object') return false;
      for (const b of Object.values(cdpInfo.bindings)) {
        if (b && typeof b === 'object' && normalizeResponseWait(b.responseWait)) return true;
      }
      return false;
    }

    function resolveSyncErrorKey(codeOrMsg) {
      if (typeof codeOrMsg !== 'string') return '';
      const trimmed = codeOrMsg.trim();
      if (!trimmed) return '';
      if (Object.prototype.hasOwnProperty.call(SYNC_ERROR_LABEL_KEYS, trimmed)) {
        return SYNC_ERROR_LABEL_KEYS[trimmed];
      }
      const lower = trimmed.toLowerCase();
      if (lower.includes('stale_confirmation')) return 'syncErrStaleConfirmation';
      if (lower.includes('wait_not_active') || lower.includes('stale_wait') || lower.includes('no_active_wait')) {
        return 'syncErrWaitNotActive';
      }
      if (lower.includes('recovery_unavailable') || lower.includes('cannot_recover') || lower.includes('reply_not_recoverable')) {
        return 'syncErrRecoveryUnavailable';
      }
      return '';
    }

    function pickLocalizedSyncMessage(rawMsg, lang) {
      if (typeof rawMsg !== 'string') return '';
      const trimmed = rawMsg.trim();
      if (!trimmed) return '';
      if (lang !== 'zh' && CJK_CHAR_RE.test(trimmed)) return '';
      return trimmed;
    }

    function resolveBindingSyncStatus(binding) {
      if (!binding || typeof binding !== 'object') return '';
      const raw = typeof binding.syncStatus === 'string' ? binding.syncStatus.trim() : '';
      if (raw && Object.prototype.hasOwnProperty.call(SYNC_STATUS_META, raw)) return raw;
      if (binding.diverged) return 'diverged';
      if (binding.chatUrl) return 'in_sync';
      if (raw) return 'unknown';
      return '';
    }

    function getSyncStatusMeta(syncStatus) {
      if (syncStatus && Object.prototype.hasOwnProperty.call(SYNC_STATUS_META, syncStatus)) {
        return SYNC_STATUS_META[syncStatus];
      }
      if (syncStatus === 'unknown') {
        return { labelKey: 'syncLabelUnknown', tone: 'idle', transient: false, attention: false, severity: 0 };
      }
      return null;
    }

    function isAnyBindingSyncTransient(cdpInfo) {
      if (!cdpInfo || !cdpInfo.bindings || typeof cdpInfo.bindings !== 'object') return false;
      for (const b of Object.values(cdpInfo.bindings)) {
        const meta = getSyncStatusMeta(resolveBindingSyncStatus(b));
        if (meta && meta.transient) return true;
      }
      return false;
    }

    function useIsBlankSession(props) {
      try {
        if (!props || typeof props.useSession !== 'function') return false;
        return Boolean(props.useSession((s) => Boolean(s && s.blank)));
      } catch (_) {
        return false;
      }
    }

    function formatCdpFeedback(res, t, fallbackMsg, lang = 'en') {
      const action = res && res.cdpAction && typeof res.cdpAction === 'object' ? res.cdpAction : null;
      const cdp = res && res.cdp && typeof res.cdp === 'object' ? res.cdp : null;
      if (!action) {
        return fallbackMsg ? { msg: fallbackMsg, tone: 'info' } : null;
      }
      switch (action.kind) {
        case 'sync': {
          const st = typeof action.status === 'string' ? action.status.trim() : '';
          const reqMode = typeof action.mode === 'string' ? action.mode.trim() : '';
          const pulled = Number(action.pulledCount || 0);
          const safeMsg = pickLocalizedSyncMessage(action.message, lang);
          const errKey = resolveSyncErrorKey(st)
            || resolveSyncErrorKey(action.error)
            || resolveSyncErrorKey(action.code)
            || (action.ok === false ? resolveSyncErrorKey(action.message) : '');
          if (errKey && (action.ok === false || errKey === resolveSyncErrorKey(st))) {
            return { msg: t(errKey), tone: 'err' };
          }
          if (st === 'wait_stopped' && action.ok !== false) {
            return { msg: t('syncWaitStopped'), tone: 'info' };
          }
          if (st === 'reply_recovered' && action.ok !== false) {
            return { msg: t('syncReplyRecovered'), tone: 'info' };
          }
          if (st === 'reply_preview') {
            return { msg: t('syncReplyPreview'), tone: 'warn' };
          }
          if (st === 'reply_pending') {
            return { msg: t('syncReplyPending'), tone: 'info' };
          }
          if (st === 'reply_receiving' && action.ok !== false) {
            return { msg: t('syncReplyReceiving'), tone: 'info' };
          }
          if (st === 'reply_paused' && action.ok !== false) {
            return { msg: t('syncReplyPaused'), tone: 'info' };
          }
          if (st === 'followup_armed' && action.ok !== false) {
            return { msg: t('followupArmedNotice'), tone: 'info' };
          }
          if (st === 'followup_disarmed' && action.ok !== false) {
            return { msg: t('followupDisarmedNotice'), tone: 'info' };
          }
          if (st === 'followup_discarded' && action.ok !== false) {
            return { msg: t('followupDiscardedNotice'), tone: 'info' };
          }
          if (st === 'rebound_fresh' || st === 'dsh_wins' || (action.ok !== false && (reqMode === 'rebind_fresh' || reqMode === 'dsh_wins'))) {
            return { msg: t('unbindDone'), tone: 'info' };
          }
          if (st === 'revision_accepted' || st === 'accepted_revision' || (action.ok !== false && reqMode === 'accept_revision')) {
            return { msg: t('syncRevisionAccepted'), tone: 'info' };
          }
          if (st === 'delivery_cleared' || st === 'delivery_reset' || st === 'delivery_retried' || st === 'retry_ready' || (action.ok !== false && reqMode === 'retry_delivery')) {
            return { msg: t('syncDeliveryCleared'), tone: 'info' };
          }
          if (st === 'history_edited') {
            return { msg: safeMsg || t('syncStatusHistoryEdited'), tone: 'warn' };
          }
          if (st === 'delivery_unknown') {
            return { msg: safeMsg || t('syncStatusDeliveryUnknown'), tone: 'warn' };
          }
          if (st === 'incomplete') {
            return { msg: t('syncStatusIncomplete'), tone: 'warn' };
          }
          if (st === 'delivery_unmatched' || st === 'web_busy') {
            return { msg: t(st === 'web_busy' ? 'syncStatusWebBusy' : 'syncStatusDeliveryUnmatched'), tone: 'warn' };
          }
          if (st === 'unavailable') {
            return { msg: safeMsg || t('syncStatusUnavailable'), tone: 'err' };
          }
          if (st === 'tab_unresponsive') {
            return { msg: t('syncStatusTabUnresponsive'), tone: 'warn' };
          }
          if (st === 'model_unverified') {
            return { msg: t('syncStatusModelUnverified'), tone: 'warn' };
          }
          if (st === 'interrupted') {
            return { msg: safeMsg || t('syncStatusInterrupted'), tone: 'warn' };
          }
          if (st === 'draft') {
            return { msg: safeMsg || t('syncStatusDraft'), tone: 'warn' };
          }
          if (action.diverged || st === 'diverged') {
            return { msg: t('syncDiverged'), tone: 'warn' };
          }
          if (st === 'checking' || st === 'busy' || st === 'importing' || st === 'sending' || st === 'generating' || st === 'committing') {
            return { msg: safeMsg || t('syncBusyNotice'), tone: 'warn' };
          }
          if (action.ok === false) {
            return { msg: safeMsg || t('actionFailed'), tone: 'err' };
          }
          if (reqMode === 'resume_input') {
            return { msg: t('syncRetryQueueResumeNotice'), tone: 'info' };
          }
          if (st === 'merged' || reqMode === 'merge') {
            return { msg: pulled > 0 ? t('syncMerged', { count: pulled }) : t('syncMergedEmpty'), tone: 'info' };
          }
          if (pulled > 0) {
            return { msg: t('syncPulled', { count: pulled }), tone: 'info' };
          }
          if (st === 'dsh_ahead') {
            return { msg: t('syncDshAheadNotice'), tone: 'info' };
          }
          return { msg: t('syncUpToDate'), tone: 'info' };
        }
        case 'refreshModels': {
          const count = Number(action.modelCount || 0);
          if (action.verified === false && count > 0) return { msg: t('modelsUnverified'), tone: 'warn' };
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
          const actionMigrationRaw = Object.prototype.hasOwnProperty.call(action, 'profileMigration')
            ? action.profileMigration
            : (cdp && cdp.profileMigration);
          const migrationFeedback = formatProfileMigrationFeedback(
            normalizeProfileMigration(actionMigrationRaw),
            t,
            Boolean(action.restartPending)
          );
          if (migrationFeedback) {
            return migrationFeedback;
          }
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
.lmcp-dock-card.err-strip {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.lmcp-dock-card.info-strip {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1));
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
.lmcp-bound-native-hint {
  margin-top: 2px;
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  line-height: 1.45;
  white-space: normal;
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
  max-width: 100%;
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
  max-height: min(60vh, 480px);
  overflow-y: auto;
  overscroll-behavior: contain;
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
.lmcp-badge.err {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 16%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-badge.busy {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);
  color: var(--dsw-alias-brand-primary);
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
.lmcp-header-dot.err {
  background: var(--dsw-alias-state-error-primary);
}
.lmcp-header-dot.accent {
  background: var(--dsw-alias-brand-primary);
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
.lmcp-sync-callout {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
}
.lmcp-sync-callout.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 9%, var(--dsw-alias-bg-layer-2));
}
.lmcp-sync-callout.err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, var(--dsw-alias-bg-layer-2));
}
.lmcp-sync-callout.info {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-2));
}
.lmcp-sync-callout.idle {
  border-color: var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
}
.lmcp-sync-callout-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.lmcp-sync-callout-title {
  font-weight: 550;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.lmcp-sync-callout-desc {
  color: var(--dsw-alias-label-primary);
  font-size: 12px;
}
.lmcp-sync-callout-detail {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
  overflow-wrap: anywhere;
}
.lmcp-sync-queued-note {
  color: var(--dsw-alias-brand-primary);
  font-size: 11.5px;
  line-height: 1.4;
  overflow-wrap: anywhere;
}
.lmcp-diverge-actions .lmcp-btn,
.lmcp-btn.warn-confirm,
.lmcp-btn.accent-confirm,
.lmcp-btn.danger-confirm {
  white-space: normal;
  text-align: center;
  overflow-wrap: anywhere;
}
.lmcp-sync-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  font-weight: 500;
  white-space: nowrap;
  flex: none;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
}
.lmcp-sync-pill.ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 34%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 11%, transparent);
  color: var(--dsw-alias-state-success-primary);
}
.lmcp-sync-pill.accent,
.lmcp-sync-pill.busy {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 11%, transparent);
  color: var(--dsw-alias-brand-primary);
}
.lmcp-sync-pill.warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent);
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-sync-pill.err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent);
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-chat-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.lmcp-btn.warn-confirm {
  border-color: var(--dsw-alias-state-warn-primary);
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 16%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-btn.accent-confirm {
  border-color: var(--dsw-alias-brand-primary);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-brand-primary);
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
.lmcp-adv-status-tag {
  display: inline-flex;
  align-items: center;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.4;
  vertical-align: middle;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-secondary);
}
.lmcp-adv-status-tag.is-warn {
  color: var(--dsw-alias-state-warn-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1));
}
.lmcp-adv-status-tag.is-info {
  color: var(--dsw-alias-brand-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, var(--dsw-alias-bg-layer-1));
}
.lmcp-adv-status-tag.is-err {
  color: var(--dsw-alias-state-error-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1));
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
.lmcp-field-error {
  font-size: 11px;
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-field-wide {
  grid-column: 1 / -1;
  min-width: 0;
}
.lmcp-field-wide .lmcp-text-input {
  max-width: none;
  box-sizing: border-box;
}
.lmcp-profile-meta {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  margin-top: 2px;
}
.lmcp-profile-path-row {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.lmcp-profile-path-label {
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
.lmcp-profile-path {
  display: block;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  word-break: break-word;
  white-space: normal;
  min-width: 0;
}
.lmcp-profile-migration {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 9px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
  min-width: 0;
  overflow-wrap: anywhere;
}
.lmcp-profile-migration.is-warn {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.lmcp-profile-migration.is-info {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 35%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1));
}
.lmcp-profile-migration.is-err {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.lmcp-profile-migration.is-ok {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.lmcp-profile-migration-title {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.lmcp-profile-migration.is-err .lmcp-profile-migration-title {
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-profile-migration.is-warn .lmcp-profile-migration-title {
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-profile-migration.is-ok .lmcp-profile-migration-title {
  color: var(--dsw-alias-state-success-primary);
}
.lmcp-profile-migration.is-info .lmcp-profile-migration-title {
  color: var(--dsw-alias-brand-primary);
}
.lmcp-profile-migration-note {
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.lmcp-profile-migration-error {
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
  word-break: break-word;
}
.lmcp-profile-migration-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 2px;
}
.lmcp-text-input[aria-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary);
}
.lmcp-wait-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 5px 10px 6px 12px;
  border-top: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 6%, var(--dsw-alias-bg-layer-1));
}
.lmcp-wait-elapsed {
  font-size: 12px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-brand-primary);
  white-space: nowrap;
}
.lmcp-collapsed-notice {
  padding-top: 0;
  padding-bottom: 6px;
  font-size: 11.5px;
}
.lmcp-collapsed-notice .lmcp-meta {
  white-space: normal;
  overflow-wrap: anywhere;
}
.lmcp-dock-bar + .lmcp-collapsed-notice {
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding-top: 6px;
}
.lmcp-collapsed-notice.err {
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, var(--dsw-alias-bg-layer-1));
}
.lmcp-collapsed-notice.err .lmcp-meta {
  color: var(--dsw-alias-state-error-primary);
}
.lmcp-collapsed-notice.warn .lmcp-meta {
  color: var(--dsw-alias-state-warn-primary);
}
.lmcp-notice-dismiss {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  opacity: 0.78;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  flex: none;
}
@media (hover: hover) {
  .lmcp-notice-dismiss:hover {
    opacity: 1;
    background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent);
  }
}
.lmcp-model-summary {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  line-height: 1.45;
}
.lmcp-model-summary-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-wrap: wrap;
}
.lmcp-model-summary-label {
  color: var(--dsw-alias-label-secondary);
  font-size: 11.5px;
}
.lmcp-model-summary-value {
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
  overflow-wrap: anywhere;
}
.lmcp-aux-fallback-note {
  margin-top: 4px;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-state-warn-primary);
  overflow-wrap: anywhere;
}
.lmcp-collapsed-notice[data-model-check-status] {
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding-top: 6px;
}
[data-model-check-status] .lmcp-meta {
  white-space: normal;
  overflow-wrap: anywhere;
}
.lmcp-reply-preview {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 2px;
  padding: 7px 8px;
  border-radius: 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
}
.lmcp-reply-preview-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.lmcp-reply-preview-label {
  font-size: 11.5px;
  color: var(--dsw-alias-label-secondary);
}
.lmcp-reply-preview-text {
  margin: 0;
  max-height: 180px;
  overflow-y: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  user-select: text;
}
.lmcp-detached-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: nowrap; min-height: 36px; padding: 6px 10px 6px 12px; }
.lmcp-detached-row.in-callout { padding: 0; min-height: 0; }
.lmcp-detached-left { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto; }
.lmcp-detached-text { color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
button.lmcp-detached-text { text-align: start; padding: 3px 0; border: 0; background: none; font-family: inherit; cursor: pointer; text-decoration: underline dotted; text-underline-offset: 3px; }
button.lmcp-detached-text:hover { color: var(--dsw-alias-brand-primary); text-decoration-style: solid; }
button.lmcp-detached-text:focus-visible, .lmcp-turn-tools-toggle:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.lmcp-detached-unverified { flex: none; display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; border: 1px dashed var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.4; white-space: nowrap; }
.lmcp-detached-more { margin-top: 4px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 6px; }
.lmcp-detached-more-summary { cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.4; user-select: none; }
.lmcp-detached-more-body { margin-top: 6px; display: flex; flex-direction: column; gap: 6px; }
.lmcp-modal-backdrop { position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 16px; background: color-mix(in srgb, var(--dsw-alias-bg-base) 52%, transparent); }
.lmcp-modal-dialog { display: flex; flex-direction: column; width: min(640px, calc(100vw - 24px)); max-height: min(82vh, 680px); border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-label-primary); overflow: hidden; outline: none; }
.lmcp-modal-head, .lmcp-modal-foot { display: flex; align-items: center; gap: 8px; padding: 10px 14px; background: var(--dsw-alias-bg-layer-1); }
.lmcp-modal-head { justify-content: space-between; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.lmcp-modal-foot { justify-content: flex-end; flex-wrap: wrap; border-top: 1px solid var(--dsw-alias-border-l1); }
.lmcp-modal-title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; }
.lmcp-modal-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.lmcp-modal-body { display: flex; flex-direction: column; gap: 12px; padding: 14px; overflow-y: auto; min-height: 0; }
.lmcp-modal-section { display: flex; flex-direction: column; gap: 6px; }
.lmcp-modal-section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.lmcp-modal-section-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.lmcp-modal-hint { font-size: 11.5px; color: var(--dsw-alias-label-secondary); line-height: 1.45; }
.lmcp-modal-preview-text { margin: 0; padding: 10px 12px; max-height: 280px; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font-family: inherit; font-size: 12.5px; line-height: 1.55; color: var(--dsw-alias-label-primary); user-select: text; }
.lmcp-modal-banner { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font-size: 12px; color: var(--dsw-alias-label-primary); }
.lmcp-modal-banner.warn { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-warn-primary); }
.lmcp-modal-banner.err { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 40%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, var(--dsw-alias-bg-layer-1)); color: var(--dsw-alias-state-error-primary); }
.lmcp-modal-banner.ok { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, var(--dsw-alias-bg-layer-1)); }
.lmcp-activity-list { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; list-style: none; }
.lmcp-activity-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; border-radius: 7px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); font-size: 12px; min-width: 0; }
.lmcp-activity-item-main { display: flex; align-items: center; gap: 7px; min-width: 0; flex: 1 1 auto; }
.lmcp-activity-name { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 12px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.lmcp-activity-meta { display: flex; align-items: center; gap: 8px; flex: none; color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap; }
.lmcp-activity-status { display: inline-flex; align-items: center; gap: 4px; padding: 1px 6px; border-radius: 999px; font-size: 11px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.lmcp-activity-status.running { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 36%, transparent); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); color: var(--dsw-alias-brand-primary); }
.lmcp-activity-status.success { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 36%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }
.lmcp-activity-status.failed { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 38%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
.lmcp-turn-tools { margin: 4px 0 6px; display: flex; flex-direction: column; gap: 6px; }
.lmcp-turn-tools-toggle { align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); border-radius: 8px; padding: 2px 9px; font-family: inherit; font-size: 11.5px; line-height: 1.5; cursor: pointer; }
@media (hover: hover) { .lmcp-turn-tools-toggle:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); } }
.lmcp-turn-tools-panel { max-height: min(45vh, 420px); overflow: auto; overscroll-behavior: contain; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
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
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 34%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 9%, var(--dsw-alias-bg-layer-1));
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
}
.lmcp-config-notice-bar > span {
  min-width: 0;
  overflow-wrap: anywhere;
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
@media (max-width: 520px) {
  .lmcp-dock-bar,
  .lmcp-chat-actions,
  .lmcp-diverge-actions,
  .lmcp-detached-row {
    flex-wrap: wrap;
  }
  .lmcp-dock-right {
    flex-wrap: wrap;
  }
  .lmcp-detached-text {
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .lmcp-activity-item {
    flex-wrap: wrap;
  }
  .lmcp-modal-dialog {
    width: calc(100vw - 16px);
    max-height: calc(100vh - 24px);
  }
  .lmcp-sync-callout {
    padding: 8px;
  }
  .lmcp-btn {
    white-space: normal;
    text-align: center;
    overflow-wrap: anywhere;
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
          const passiveListeners = new Set(); // listener (no extra getState/timer)

          const isDocHidden = () => (typeof document !== 'undefined' && Boolean(document.hidden));

          const computeIntervalMs = () => {
            if (subscribers.size === 0 || isDocHidden() || pausedByPluginChange) return null;
            const cdp = currentState && currentState.cdp;
            const browserBusy = Boolean(cdp && cdp.browserStatus === 'busy');
            const profileMigrationStatus = cdp && cdp.profileMigration && cdp.profileMigration.status;
            const profileMigrating = profileMigrationStatus === 'pending' || profileMigrationStatus === 'moving';
            if (browserBusy || profileMigrating || isAnyBindingSyncTransient(cdp) || isAnyBindingWaiting(cdp) || isAnyBindingDetachedActive(cdp)) return 2500;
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
            for (const listener of passiveListeners) {
              try { listener(next); } catch (_) {}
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

          const subscribePassive = (listener) => {
            passiveListeners.add(listener);
            if (currentState !== null) {
              try { listener(currentState); } catch (_) {}
            }
            return () => {
              passiveListeners.delete(listener);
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
            passiveListeners.clear();
          };

          return {
            getSnapshot: () => currentState,
            publish,
            refresh,
            subscribe,
            subscribePassive,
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
        function useBridgeController(tier = 'normal', opts = null) {
          const t = useBridgeT();
          const scopeId = (opts && typeof opts.sessionId === 'string') ? opts.sessionId : '';
          const activeScopeRef = useRef(scopeId);
          activeScopeRef.current = scopeId;
          const [state, setState] = useState(() => bridgeStore.getSnapshot());
          const [busy, setBusy] = useState(false);
          const [noticeState, setNoticeState] = useState({ scopeId, msg: '', key: '', tone: 'info' });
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
            if (noticeTimerRef.current) {
              clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = null;
            }
            setNoticeState((prev) => (prev.scopeId === scopeId ? prev : { scopeId, msg: '', key: '', tone: 'info' }));
          }, [scopeId]);

          useEffect(() => {
            if (!tier) return undefined;
            return bridgeStore.subscribe(tier, (next) => setState(next));
          }, [tier]);

          const dismissNotice = useCallback(() => {
            if (noticeTimerRef.current) {
              clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = null;
            }
            setNoticeState({ scopeId: activeScopeRef.current, msg: '', key: '', tone: 'info' });
          }, []);

          const showNotice = useCallback((msg, toneOrErr = false, msgKey = '', targetScopeId = activeScopeRef.current) => {
            if (!msg && !msgKey) return;
            if (targetScopeId !== activeScopeRef.current) return;
            const tone = toneOrErr === true ? 'err' : (toneOrErr === 'warn' || toneOrErr === 'err' ? toneOrErr : 'info');
            if (noticeTimerRef.current) {
              clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = null;
            }
            setNoticeState({ scopeId: targetScopeId, msg: msg || '', key: msgKey || '', tone });
            // Keep error notices visible until explicitly dismissed or session switches.
            if (tone !== 'err') {
              noticeTimerRef.current = setTimeout(() => {
                setNoticeState((prev) => (prev.scopeId === targetScopeId ? { scopeId: targetScopeId, msg: '', key: '', tone: 'info' } : prev));
                noticeTimerRef.current = null;
              }, 3500);
            }
          }, []);

          const cancelConfirm = useCallback(() => {
            if (confirmTimerRef.current) {
              clearTimeout(confirmTimerRef.current);
              confirmTimerRef.current = null;
            }
            setConfirmAction(null);
          }, []);

          const armOrRunConfirm = useCallback((kind, onConfirmed, timeoutMs = 6000) => {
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
            }, timeoutMs);
          }, [confirmAction]);

          const refresh = useCallback(() => bridgeStore.refresh(), []);

          const runAction = useCallback(async (fn, formatFeedback) => {
            const callScopeId = activeScopeRef.current;
            const face = readFace(ctx);
            if (!face) {
              showNotice(t('bridgeNotReady'), 'err', 'bridgeNotReady', callScopeId);
              return null;
            }
            setBusy(true);
            try {
              const res = unwrapRemote(await fn(face));
              if (res && typeof res === 'object' && Array.isArray(res.exposedSessions)) {
                // Recovery text belongs only to the requesting dock. Keep it
                // out of the shared state broadcast to every mounted session.
                if (res.cdpAction?.status === 'reply_preview' || typeof res.cdpAction?.replyText === 'string') {
                  const { cdpAction, ...snapshot } = res;
                  publishBridgeState(snapshot);
                } else publishBridgeState(res);
              } else {
                await bridgeStore.refresh();
              }
              if (activeScopeRef.current !== callScopeId) return res;
              const activeLang = readActiveLang();
              let feedback = null;
              if (typeof formatFeedback === 'function') {
                feedback = formatFeedback(res, t, activeLang);
              } else if (res && res.cdpAction) {
                feedback = formatCdpFeedback(res, t, formatFeedback, activeLang);
              } else if (typeof formatFeedback === 'string' && formatFeedback) {
                feedback = { msg: formatFeedback, tone: 'info' };
              }
              if (feedback) {
                if (typeof feedback === 'string') showNotice(feedback, 'info', '', callScopeId);
                else if (feedback.msg) {
                  showNotice(feedback.msg, feedback.isErr ? 'err' : (feedback.isWarn ? 'warn' : (feedback.tone || 'info')), '', callScopeId);
                }
              }
              return res;
            } catch (err) {
              if (activeScopeRef.current !== callScopeId) return null;
              const activeLang = readActiveLang();
              const errKey = resolveSyncErrorKey(err && err.code)
                || resolveSyncErrorKey(err && err.status)
                || resolveSyncErrorKey(err && err.message ? String(err.message) : '');
              const safeErr = errKey
                ? t(errKey)
                : pickLocalizedSyncMessage(err && err.message ? String(err.message) : '', activeLang);
              showNotice(safeErr || t('actionFailed'), 'err', errKey || (!safeErr ? 'actionFailed' : ''), callScopeId);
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

          const isCurrentNotice = noticeState.scopeId === scopeId;
          const resolvedNotice = isCurrentNotice ? (noticeState.key ? t(noticeState.key) : noticeState.msg) : '';
          const noticeTone = isCurrentNotice ? noticeState.tone : 'info';
          return {
            t,
            lang: readActiveLang(),
            state,
            busy,
            notice: resolvedNotice,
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
            dismissNotice,
            cancelConfirm,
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

        function NoticeStrip({ notice, tone = 'info', onDismiss = null, t, variant = 'inline' }) {
          if (!notice) return null;
          const isErr = tone === 'err';
          const isWarn = tone === 'warn';
          const toneCls = isErr ? ' err' : (isWarn ? ' warn' : '');
          const dismissBtn = (isErr && typeof onDismiss === 'function')
            ? h('button', {
                className: 'lmcp-notice-dismiss',
                type: 'button',
                'aria-label': t('dismissNotice'),
                onClick: onDismiss,
              }, '×')
            : null;
          if (variant === 'bar') {
            return h('div', {
              className: `lmcp-config-notice-bar${toneCls}`,
              role: isErr ? 'alert' : 'status',
              'aria-live': isErr ? 'assertive' : 'polite',
            }, h('span', null, notice), dismissBtn);
          }
          return h('div', {
            className: `lmcp-dock-inline-strip lmcp-collapsed-notice${toneCls}`,
            role: isErr ? 'alert' : 'status',
            'aria-live': isErr ? 'assertive' : 'polite',
          },
            h('div', { className: 'lmcp-dock-left' },
              h('span', { className: `lmcp-dot ${isErr ? 'err' : (isWarn ? 'warn' : 'accent')}`, 'aria-hidden': true }),
              h('span', { className: 'lmcp-meta', title: notice }, notice)
            ),
            dismissBtn ? h('div', { className: 'lmcp-dock-right' }, dismissBtn) : null
          );
        }

        function renderNoticeBar(ctrl) {
          return h(NoticeStrip, {
            notice: ctrl.notice,
            tone: ctrl.noticeTone,
            onDismiss: ctrl.dismissNotice,
            t: ctrl.t,
            variant: 'bar',
          });
        }

        function ConnectorStatusBadge({ status, mentionName, t }) {
          const view = getConnectorStatusView(status, mentionName, t);
          return h('span', { className: `lmcp-badge ${view.badgeCls}`, 'data-connector-status': status },
            view.text
          );
        }

        function ConnectorGuidanceStrip({ status, mentionName, t, canOpenSettings = false, onOpenSettings = null }) {
          if (status === 'ok') return null;
          const isFailed = status === 'failed';
          const tone = isFailed ? 'err' : 'info';
          const text = t(isFailed ? 'connectorGuideFailed' : 'connectorGuideUnknown', { name: mentionName || 'LocalMCP' });
          return h('div', {
            className: `lmcp-sync-callout ${tone}`,
            role: isFailed ? 'alert' : 'status',
            'data-connector-guide': status,
          },
            h('div', { className: 'lmcp-sync-callout-head' },
              h('span', { className: `lmcp-dot ${isFailed ? 'err' : 'warn'}`, 'aria-hidden': true }),
              h('span', { className: 'lmcp-sync-callout-title' }, getConnectorStatusView(status, mentionName, t).text)
            ),
            h('div', { className: 'lmcp-sync-callout-desc' }, text),
            canOpenSettings && typeof onOpenSettings === 'function'
              ? h('div', { className: 'lmcp-diverge-actions' },
                  h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    onClick: onOpenSettings,
                  }, t('connectorOpenSetup'))
                )
              : null
          );
        }

        function AuxRoutingFallbackNotice({ auxState, t }) {
          if (!auxState || !auxState.isFallback || !auxState.configuredLabel) return null;
          const text = auxState.effectiveLabel
            ? t('auxEffectiveFallback', { configured: auxState.configuredLabel, effective: auxState.effectiveLabel })
            : t('auxEffectiveUnavailable', { configured: auxState.configuredLabel });
          return h('div', { className: 'lmcp-aux-fallback-note', role: 'status', 'data-aux-fallback': auxState.effectiveLabel ? 'fallback' : 'none' },
            text
          );
        }

        function ModelSelectionSummary({ selectedModel, isGeminiModel, models, modelCheck, t }) {
          if (!isGeminiModel && (!Array.isArray(models) || models.length === 0)) return null;
          const actualWebModel = findUniqueSelectedWebModel(models);
          const dshEffortKey = (selectedModel && selectedModel.reasoningEffort && Object.prototype.hasOwnProperty.call(REASONING_EFFORT_LABEL_KEYS, selectedModel.reasoningEffort))
            ? REASONING_EFFORT_LABEL_KEYS[selectedModel.reasoningEffort]
            : '';
          const dshLabel = selectedModel && isGeminiModel
            ? `${selectedModel.model ? selectedModel.model.replace(/^web:/, '') : t('followWebLabel')}${dshEffortKey ? ` · ${t(dshEffortKey)}` : ''}`
            : '';
          const actualEffortKey = actualWebModel ? getSelectedModelReasoningKey(actualWebModel) : '';
          const actualLabel = actualWebModel
            ? `${actualWebModel.label}${actualEffortKey ? ` · ${t(actualEffortKey)}` : ''}`
            : t('modelWebUnverified');
          const needsVerifyTag = Boolean(
            actualWebModel
            && modelCheck
            && ['checking', 'busy', 'loading_timeout', 'unverified', 'tab_unresponsive'].includes(modelCheck.status)
          );
          return h('div', { className: 'lmcp-model-summary', 'data-model-summary': 'true' },
            dshLabel
              ? h('div', { className: 'lmcp-model-summary-item' },
                  h('span', { className: 'lmcp-model-summary-label' }, t('modelDshSelection')),
                  h('span', { className: 'lmcp-model-summary-value', 'data-dsh-selection': dshLabel }, dshLabel)
                )
              : null,
            h('div', { className: 'lmcp-model-summary-item' },
              h('span', { className: 'lmcp-model-summary-label' }, t('modelWebActual')),
              h('span', { className: 'lmcp-model-summary-value', 'data-web-actual': actualWebModel ? actualLabel : 'unverified' }, actualLabel),
              needsVerifyTag ? h('span', { className: 'lmcp-badge warn' }, t('modelWebUnverifiedTag')) : null
            )
          );
        }

        function FailedFollowupCallout({
          followup,
          blockedByUnverified,
          disabled,
          t,
          onFollowupAction,
          confirmKey,
          isConfirmArmed,
          armOrRunConfirm,
          cancelConfirm,
        }) {
          if (!followup) return null;
          const armedDiscard = isConfirmArmed('discard_followup');
          const summary = blockedByUnverified
            ? t('followupPendingCounts', { inputs: followup.inputCount, images: followup.imageCount })
            : getFailedFollowupSummary(followup, t);
          return h('div', {
            className: `lmcp-sync-callout ${followup.armed ? 'info' : 'warn'}`,
            role: blockedByUnverified ? 'status' : 'alert',
            'data-failed-followup': followup.id,
          },
            h('div', { className: 'lmcp-sync-callout-head' },
              h('span', { className: `lmcp-dot ${followup.armed ? 'accent' : 'warn'}`, 'aria-hidden': true }),
              h('span', { className: 'lmcp-sync-callout-title' }, t(blockedByUnverified ? 'followupPendingTitle' : 'followupTitle'))
            ),
            h('div', { className: 'lmcp-sync-callout-desc' }, summary),
            h('div', { className: 'lmcp-sync-callout-detail' }, t('followupLifetime')),
            followup.armed && !blockedByUnverified
              ? h('div', { className: 'lmcp-sync-queued-note' }, t('followupArmedHint'))
              : null,
            blockedByUnverified
              ? h('div', { className: 'lmcp-sync-callout-detail' }, t('followupVerifyFirstHint'))
              : null,
            h('div', { className: 'lmcp-diverge-actions' },
              followup.armed
                ? h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    disabled,
                    onClick: () => onFollowupAction('disarm_followup'),
                  }, t('followupBtnDisarm'))
                : h('button', {
                    className: 'lmcp-btn primary',
                    type: 'button',
                    disabled: disabled || blockedByUnverified,
                    onClick: () => onFollowupAction('arm_followup'),
                  }, t('followupBtnArm')),
              h('button', {
                className: `lmcp-btn ${armedDiscard ? 'danger-confirm' : 'ghost'}`,
                type: 'button',
                disabled,
                onClick: () => armOrRunConfirm(confirmKey('discard_followup'), () => onFollowupAction('discard_followup')),
              }, armedDiscard ? t('followupBtnDiscardConfirm') : t('followupBtnDiscard')),
              armedDiscard
                ? h('button', {
                    className: 'lmcp-btn ghost',
                    type: 'button',
                    disabled,
                    onClick: () => cancelConfirm(),
                  }, t('cancel'))
                : null
            )
          );
        }

        // Shared Sessions & Recent Tool Calls renderer (ZERO drift between Dock Tab 2 and Config Card 3).
        function renderSessionsSection(ctrl, { currentSessionId = '', titleKey = 'activeSessionsTitle', description = '' } = {}) {
          const t = ctrl.t;
          const state = ctrl.state;
          const exposedSessions = (state && Array.isArray(state.exposedSessions)) ? state.exposedSessions : [];
          const exposedCount = exposedSessions.length;
          const recentCalls = (state && Array.isArray(state.recentCalls)) ? state.recentCalls : [];
          const dormantCount = (state && Number.isFinite(Number(state.dormantCount))) ? Number(state.dormantCount) : 0;
          const bindings = (state && state.cdp && state.cdp.bindings && typeof state.cdp.bindings === 'object') ? state.cdp.bindings : {};

          return h('div', { className: 'lmcp-section' },
            h('div', { className: 'lmcp-section-head' },
              h('div', { className: 'lmcp-config-card-title-wrap' },
                h('span', { className: titleKey === 'configSessionsTitle' ? 'lmcp-config-card-title' : 'lmcp-section-title' },
                  t(titleKey, { count: exposedCount })
                ),
                description ? h('span', { className: 'lmcp-config-card-desc' }, description) : null
              ),
              h('div', { className: 'lmcp-dock-right' },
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
                    const activeLabel = formatLastActive(s.lastActiveAt, t);
                    const tailMeta = [activeLabel || null, t('toolCount', { count: s.toolCount || 0 })].filter(Boolean).join(' · ');
                    const b = bindings[s.sessionId] || null;
                    const bSyncStatus = resolveBindingSyncStatus(b);
                    const bSyncMeta = getSyncStatusMeta(bSyncStatus);
                    const bDotCls = (bSyncMeta && bSyncMeta.tone === 'err')
                      ? 'lmcp-dot err'
                      : ((bSyncMeta && bSyncMeta.tone === 'warn')
                        ? 'lmcp-dot warn'
                        : ((bSyncMeta && bSyncMeta.transient) ? 'lmcp-dot pulse' : 'lmcp-dot ok'));
                    const showSyncBadge = Boolean(bSyncMeta && bSyncStatus !== 'in_sync' && bSyncStatus !== 'unknown');
                    const bBadgeCls = bSyncMeta
                      ? (bSyncMeta.tone === 'err' ? ' err' : (bSyncMeta.tone === 'warn' ? ' warn' : (bSyncMeta.transient ? ' busy' : ' accent')))
                      : '';
                    return h('div', {
                      key: s.sessionId,
                      className: `lmcp-sess-item${isHere ? ' is-current' : ''}`,
                    },
                      h('div', { className: 'lmcp-sess-main' },
                        h('span', { className: bDotCls }),
                        h('div', { className: 'lmcp-sess-text' },
                          h('div', { className: 'lmcp-sess-top' },
                            h('span', { className: 'lmcp-alias-chip', title: `dsh_session: ${s.alias}` }, s.alias),
                            s.shortId ? h('span', { className: 'lmcp-sid-tag', title: `Session ID: ${s.sessionId}` }, `#${s.shortId}`) : null,
                            isHere ? h('span', { className: 'lmcp-badge accent' }, t('badgeCurrent')) : null,
                            showSyncBadge ? h('span', { className: `lmcp-badge${bBadgeCls}` }, t(bSyncMeta.labelKey)) : null,
                            s.remoteHost ? h('span', { className: 'lmcp-badge' }, t('badgeRemote', { host: s.remoteHost })) : null
                          ),
                          h('div', { className: 'lmcp-sess-sub', title: `${s.cwd || ''}${s.cwd ? ' · ' : ''}${s.sessionId}` },
                            h('span', { className: 'lmcp-sess-path' }, s.cwd || t('unknownCwd')),
                            h('span', { className: 'lmcp-sess-tail' }, `· ${tailMeta}`)
                          )
                        )
                      )
                    );
                  })
                )
              : h('div', { className: 'lmcp-tip' }, t('emptySessions')),
            h('div', { className: 'lmcp-tip' }, t('autoExposureHint')),
            dormantCount > 0 ? h('div', { className: 'lmcp-tip' }, t('dormantCountHint', { count: dormantCount })) : null,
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
          const activeLang = ctrl.lang || 'en';
          const rtSettings = (cdpInfo && cdpInfo.runtimeSettings && typeof cdpInfo.runtimeSettings === 'object')
            ? cdpInfo.runtimeSettings
            : ((state && state.settings && typeof state.settings === 'object') ? state.settings : {});
          const canEditPort = (cdpInfo && typeof cdpInfo.canEditPort === 'boolean')
            ? cdpInfo.canEditPort
            : (rtSettings.canEditPort !== false);
          const currentPortVal = rtSettings.port ?? (state && state.port) ?? '';
          const currentReplyTimeout = parseTimeoutMinutes(rtSettings.replyTimeoutMinutes) ?? DEFAULT_REPLY_TIMEOUT_MINUTES;
          const currentPostToolTimeout = parseTimeoutMinutes(rtSettings.postToolTimeoutMinutes) ?? DEFAULT_POST_TOOL_TIMEOUT_MINUTES;
          const currentTabIdleMinutes = parseIntInRange(rtSettings.tabIdleMinutes, MIN_TAB_IDLE_MINUTES, MAX_TAB_IDLE_MINUTES) ?? DEFAULT_TAB_IDLE_MINUTES;
          const currentMaxManagedTabs = parseIntInRange(rtSettings.maxManagedTabs, MIN_MAX_MANAGED_TABS, MAX_MAX_MANAGED_TABS) ?? DEFAULT_MAX_MANAGED_TABS;
          const effectiveProfileDir = (cdpInfo && typeof cdpInfo.profileDir === 'string') ? cdpInfo.profileDir.trim() : '';
          const profileMigration = normalizeProfileMigration(cdpInfo && cdpInfo.profileMigration);
          const isProfileDraftMigration = isProfileMigrationDraftStatus(profileMigration);
          const isProfileMoving = Boolean(profileMigration && profileMigration.status === 'moving');
          const originalProfileDir = String(rtSettings.chromeProfileDir || '');
          const syncedProfileDir = resolveProfileInputValue(rtSettings, profileMigration);
          const migrationKey = profileMigration
            ? `${profileMigration.status}|${profileMigration.from}|${profileMigration.to}`
            : '';
          const prevMigrationKeyRef = useRef(migrationKey);
          const [draft, setDraft] = useState(() => ({
            cdpUrl: String(rtSettings.cdpUrl || ''),
            mcpMentionName: String(rtSettings.mcpMentionName || ''),
            port: String(currentPortVal),
            chromeBin: String(rtSettings.chromeBin || ''),
            replyTimeoutMinutes: String(currentReplyTimeout),
            postToolTimeoutMinutes: String(currentPostToolTimeout),
          }));
          const [profileDirDraft, setProfileDirDraft] = useState(() => syncedProfileDir);
          // Preserve edited fields across polls while following the saved value of other fields.
          const [tabDraft, setTabDraft] = useState({});
          const tabIdleDraft = tabDraft.tabIdleMinutes ?? String(currentTabIdleMinutes);
          const maxTabsDraft = tabDraft.maxManagedTabs ?? String(currentMaxManagedTabs);
          const [otherDirty, setOtherDirty] = useState(false);
          const [profileDirDirty, setProfileDirDirty] = useState(false);
          const [fieldErrors, setFieldErrors] = useState({});
          const [tabErrors, setTabErrors] = useState({});

          useEffect(() => {
            if (otherDirty) return;
            setDraft({
              cdpUrl: String(rtSettings.cdpUrl || ''),
              mcpMentionName: String(rtSettings.mcpMentionName || ''),
              port: String(currentPortVal),
              chromeBin: String(rtSettings.chromeBin || ''),
              replyTimeoutMinutes: String(currentReplyTimeout),
              postToolTimeoutMinutes: String(currentPostToolTimeout),
            });
            setFieldErrors({});
          }, [
            otherDirty,
            rtSettings.cdpUrl,
            rtSettings.mcpMentionName,
            currentPortVal,
            rtSettings.chromeBin,
            currentReplyTimeout,
            currentPostToolTimeout,
          ]);

          useEffect(() => {
            const prevKey = prevMigrationKeyRef.current;
            prevMigrationKeyRef.current = migrationKey;
            const transitioned = prevKey !== migrationKey;
            if (
              transitioned
              && profileMigration
              && (profileMigration.status === 'moving'
                || profileMigration.status === 'moved'
                || profileMigration.status === 'cleanup_pending')
            ) {
              setProfileDirDirty(false);
              setProfileDirDraft(syncedProfileDir);
              return;
            }
            if (!profileDirDirty || isProfileMoving) {
              setProfileDirDraft(syncedProfileDir);
              if (isProfileMoving && profileDirDirty) setProfileDirDirty(false);
            }
          }, [migrationKey, profileDirDirty, isProfileMoving, syncedProfileDir]);

          const updateField = (key, val) => {
            if (key === 'chromeProfileDir') {
              setProfileDirDirty(true);
              setProfileDirDraft(val);
              return;
            }
            if (key === 'tabIdleMinutes' || key === 'maxManagedTabs') {
              setTabDraft(prev => ({ ...prev, [key]: val }));
              const off = key === 'tabIdleMinutes' && parseIntInRange(val, MIN_TAB_IDLE_MINUTES, MAX_TAB_IDLE_MINUTES) === 0;
              setTabErrors(prev => off ? {} : { ...prev, [key]: undefined });
              return;
            }
            setOtherDirty(true);
            setDraft((prev) => ({ ...prev, [key]: val }));
            setFieldErrors((prev) => {
              if (!prev || !prev[key]) return prev;
              const next = { ...prev };
              delete next[key];
              return next;
            });
          };

          const runProfileOnlyUpdate = async (nextDir, targetTo) => {
            const payload = { chromeProfileDir: nextDir };
            if (targetTo) payload.profileMigrationTarget = targetTo;
            const res = await ctrl.runAction(
              (f) => f.updateSettings(payload),
              (r, tr, lang) => formatCdpFeedback(r, tr, tr('settingsSaved'), lang)
            );
            if (res) setProfileDirDirty(false);
          };

          const parsedTabIdle = parseIntInRange(tabIdleDraft, MIN_TAB_IDLE_MINUTES, MAX_TAB_IDLE_MINUTES);
          const tabCleanupDisabled = parsedTabIdle === 0;
          const handleSave = async () => {
            const parsedReply = parseTimeoutMinutes(draft.replyTimeoutMinutes);
            const parsedPostTool = parseTimeoutMinutes(draft.postToolTimeoutMinutes);
            const parsedMaxTabs = parseIntInRange(maxTabsDraft, MIN_MAX_MANAGED_TABS, MAX_MAX_MANAGED_TABS);
            const nextErrors = {};
            const nextTabErrors = {};
            if (parsedReply === null) nextErrors.replyTimeoutMinutes = 'advTimeoutInvalid';
            if (parsedPostTool === null) nextErrors.postToolTimeoutMinutes = 'advTimeoutInvalid';
            if (parsedTabIdle === null) nextTabErrors.tabIdleMinutes = 'advTabIdleInvalid';
            if (!tabCleanupDisabled && parsedMaxTabs === null) nextTabErrors.maxManagedTabs = 'advMaxTabsInvalid';
            if (Object.keys(nextErrors).length > 0 || Object.keys(nextTabErrors).length > 0) {
              setFieldErrors(nextErrors);
              setTabErrors(nextTabErrors);
              const noticeKey = Object.keys(nextErrors).length > 0
                ? 'advTimeoutInvalid'
                : (nextTabErrors.tabIdleMinutes || nextTabErrors.maxManagedTabs);
              ctrl.showNotice(t(noticeKey), 'err', noticeKey);
              return;
            }
            setFieldErrors({});
            setTabErrors({});
            const nextProfileDir = (isProfileMoving || !profileDirDirty)
              ? syncedProfileDir
              : profileDirDraft.trim();
            const payload = {
              cdpUrl: draft.cdpUrl.trim(),
              mcpMentionName: draft.mcpMentionName.trim(),
              chromeBin: draft.chromeBin.trim(),
              chromeProfileDir: nextProfileDir,
              replyTimeoutMinutes: parsedReply,
              postToolTimeoutMinutes: parsedPostTool,
            };
            if (tabDraft.tabIdleMinutes !== undefined) payload.tabIdleMinutes = parsedTabIdle;
            if (tabDraft.maxManagedTabs !== undefined && !tabCleanupDisabled) payload.maxManagedTabs = parsedMaxTabs;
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
            const res = await ctrl.runAction((f) => f.updateSettings(payload), (r, tr, lang) => formatCdpFeedback(r, tr, tr('settingsSaved'), lang));
            if (res) {
              setOtherDirty(false);
              setProfileDirDirty(false);
              setTabDraft({});
            }
          };

          const savedTabCleanupSummary = currentTabIdleMinutes === 0
            ? t('advTabCleanupSummaryOff')
            : t('advTabCleanupSummary', { minutes: currentTabIdleMinutes, max: currentMaxManagedTabs });
          const profileInputValue = (isProfileMoving || !profileDirDirty)
            ? syncedProfileDir
            : profileDirDraft;
          const profilePlaceholder = (isProfileDraftMigration && profileMigration && profileMigration.requested === '')
            ? t('advProfileDirDefaultTag')
            : t('advProfileDirHint');
          let summaryBadge = null;
          let migrationPanel = null;
          if (profileMigration) {
            const st = profileMigration.status;
            const skippedText = formatSkippedBytes(profileMigration.skippedBytes);
            const safeError = (st === 'failed' || st === 'cleanup_pending')
              ? formatProfileMigrationError(profileMigration.error, st, activeLang, t)
              : '';
            let toneCls = 'is-info';
            let titleText = '';
            let hintText = '';
            if (st === 'pending') {
              toneCls = 'is-warn';
              titleText = t('advProfileMigrationPending');
              summaryBadge = { tone: 'warn', label: t('advProfileSummaryPending') };
            } else if (st === 'moving') {
              toneCls = 'is-info';
              titleText = t('advProfileMigrationMoving');
              hintText = t('advProfileMigrationMovingLocked');
              summaryBadge = { tone: 'info', label: t('advProfileSummaryMoving') };
            } else if (st === 'failed') {
              toneCls = 'is-err';
              titleText = t('advProfileMigrationFailed');
              summaryBadge = { tone: 'err', label: t('advProfileSummaryFailed') };
            } else if (st === 'moved') {
              toneCls = 'is-ok';
              titleText = t('advProfileMigrationMoved');
            } else if (st === 'cleanup_pending') {
              toneCls = 'is-warn';
              titleText = t('advProfileMigrationCleanupPending');
              summaryBadge = { tone: 'warn', label: t('advProfileSummaryCleanup') };
            }
            const targetDisplay = profileMigration.to
              ? (isProfileDraftMigration && profileMigration.requested === ''
                ? `${profileMigration.to} (${t('advProfileDirDefaultTag')})`
                : profileMigration.to)
              : (isProfileDraftMigration && profileMigration.requested === '' ? t('advProfileDirDefaultTag') : '');
            const showTargetRow = isProfileDraftMigration
              ? Boolean(targetDisplay)
              : Boolean(profileMigration.to && profileMigration.to !== effectiveProfileDir);
            const showRemainingRow = st === 'cleanup_pending' && Boolean(profileMigration.remaining);
            const showSourceRow = Boolean(
              profileMigration.from
              && profileMigration.from !== effectiveProfileDir
              && !(showRemainingRow && profileMigration.remaining === profileMigration.from)
            );
            migrationPanel = h('div', {
              className: `lmcp-profile-migration ${toneCls}`,
              role: 'status',
              'data-profile-migration-status': st,
            },
              h('span', { className: 'lmcp-profile-migration-title' }, titleText),
              showSourceRow ? h('div', { className: 'lmcp-profile-path-row' },
                h('span', { className: 'lmcp-profile-path-label' }, t('advProfileDirSource')),
                h('code', { className: 'lmcp-profile-path' }, profileMigration.from)
              ) : null,
              showRemainingRow ? h('div', { className: 'lmcp-profile-path-row' },
                h('span', { className: 'lmcp-profile-path-label' }, t('advProfileDirRemaining')),
                h('code', { className: 'lmcp-profile-path' }, profileMigration.remaining)
              ) : null,
              showTargetRow ? h('div', { className: 'lmcp-profile-path-row' },
                h('span', { className: 'lmcp-profile-path-label' }, t('advProfileDirTarget')),
                h('code', { className: 'lmcp-profile-path' }, targetDisplay)
              ) : null,
              safeError ? h('div', { className: 'lmcp-profile-migration-error' },
                `${t('advProfileMigrationErrorLabel')} ${safeError}`
              ) : null,
              st === 'moved' && skippedText
                ? h('span', { className: 'lmcp-profile-migration-note' },
                  t('advProfileMigrationSkippedDetail', { size: skippedText })
                )
                : null,
              hintText ? h('span', { className: 'lmcp-profile-migration-note' }, hintText) : null,
              (st === 'pending' || st === 'failed') ? h('div', { className: 'lmcp-profile-migration-actions' },
                st === 'failed' ? h('button', {
                  className: 'lmcp-btn primary',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: () => runProfileOnlyUpdate(profileMigration.requested, profileMigration.to),
                }, t('advProfileActionRetry')) : null,
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: () => runProfileOnlyUpdate(originalProfileDir, profileMigration.to),
                }, t('advProfileActionCancel'))
              ) : null
            );
          }

          return h('details', { className: 'lmcp-advanced' },
            h('summary', { className: 'lmcp-advanced-summary' },
              h('span', null, t('advancedTitle')),
              h('span', {
                className: 'lmcp-adv-status-tag',
                'data-tab-cleanup-summary': currentTabIdleMinutes === 0 ? 'off' : 'active',
              }, savedTabCleanupSummary),
              summaryBadge ? h('span', {
                className: `lmcp-adv-status-tag is-${summaryBadge.tone}`,
                'data-profile-migration-summary': profileMigration.status,
              }, summaryBadge.label) : null
            ),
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
                h('div', { className: 'lmcp-field lmcp-field-wide' },
                  h('label', { className: 'lmcp-field-label', htmlFor: 'lmcp-chrome-profile-dir' }, t('advProfileDir')),
                  h('input', {
                    id: 'lmcp-chrome-profile-dir',
                    className: 'lmcp-text-input',
                    type: 'text',
                    'aria-label': t('advProfileDir'),
                    value: profileInputValue,
                    placeholder: profilePlaceholder,
                    disabled: ctrl.busy || isProfileMoving,
                    onChange: (e) => updateField('chromeProfileDir', e.target.value),
                  }),
                  h('span', { className: 'lmcp-field-hint' }, t('advProfileDirHint')),
                  (effectiveProfileDir || migrationPanel) ? h('div', { className: 'lmcp-profile-meta' },
                    effectiveProfileDir ? h('div', { className: 'lmcp-profile-path-row' },
                      h('span', { className: 'lmcp-profile-path-label' }, t('advProfileDirActive')),
                      h('code', { className: 'lmcp-profile-path' }, effectiveProfileDir)
                    ) : null,
                    migrationPanel
                  ) : null
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advReplyTimeout')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'number',
                    min: MIN_TIMEOUT_MINUTES,
                    max: MAX_TIMEOUT_MINUTES,
                    step: 1,
                    inputMode: 'numeric',
                    'aria-label': t('advReplyTimeout'),
                    'aria-invalid': fieldErrors.replyTimeoutMinutes ? 'true' : undefined,
                    value: draft.replyTimeoutMinutes,
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('replyTimeoutMinutes', e.target.value),
                  }),
                  h('span', { className: fieldErrors.replyTimeoutMinutes ? 'lmcp-field-error' : 'lmcp-field-hint' },
                    fieldErrors.replyTimeoutMinutes ? t(fieldErrors.replyTimeoutMinutes) : t('advReplyTimeoutHint'))
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advPostToolTimeout')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'number',
                    min: MIN_TIMEOUT_MINUTES,
                    max: MAX_TIMEOUT_MINUTES,
                    step: 1,
                    inputMode: 'numeric',
                    'aria-label': t('advPostToolTimeout'),
                    'aria-invalid': fieldErrors.postToolTimeoutMinutes ? 'true' : undefined,
                    value: draft.postToolTimeoutMinutes,
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('postToolTimeoutMinutes', e.target.value),
                  }),
                  h('span', { className: fieldErrors.postToolTimeoutMinutes ? 'lmcp-field-error' : 'lmcp-field-hint' },
                    fieldErrors.postToolTimeoutMinutes ? t(fieldErrors.postToolTimeoutMinutes) : t('advPostToolTimeoutHint'))
                )
              ),
              h('div', { className: 'lmcp-config-divider' }),
              h('div', { className: 'lmcp-section-head' },
                h('span', { className: 'lmcp-section-title' }, t('advTabCleanupTitle')),
                tabCleanupDisabled
                  ? h('span', { className: 'lmcp-adv-status-tag', 'data-tab-cleanup-state': 'off' }, t('advTabCleanupOffBadge'))
                  : null
              ),
              h('div', { className: 'lmcp-field-grid' },
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advTabIdleMinutes')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'number',
                    min: MIN_TAB_IDLE_MINUTES,
                    max: MAX_TAB_IDLE_MINUTES,
                    step: 1,
                    inputMode: 'numeric',
                    'aria-label': t('advTabIdleMinutes'),
                    'aria-invalid': tabErrors.tabIdleMinutes ? 'true' : undefined,
                    value: tabIdleDraft,
                    disabled: ctrl.busy,
                    onChange: (e) => updateField('tabIdleMinutes', e.target.value),
                  }),
                  h('span', { className: tabErrors.tabIdleMinutes ? 'lmcp-field-error' : 'lmcp-field-hint' },
                    tabErrors.tabIdleMinutes
                      ? t(tabErrors.tabIdleMinutes)
                      : t(tabCleanupDisabled ? 'advTabIdleMinutesOffHint' : 'advTabIdleMinutesHint'))
                ),
                h('label', { className: 'lmcp-field' },
                  h('span', { className: 'lmcp-field-label' }, t('advMaxManagedTabs')),
                  h('input', {
                    className: 'lmcp-text-input',
                    type: 'number',
                    min: MIN_MAX_MANAGED_TABS,
                    max: MAX_MAX_MANAGED_TABS,
                    step: 1,
                    inputMode: 'numeric',
                    'aria-label': t('advMaxManagedTabs'),
                    'aria-invalid': tabErrors.maxManagedTabs ? 'true' : undefined,
                    value: maxTabsDraft,
                    disabled: ctrl.busy || tabCleanupDisabled,
                    onChange: (e) => updateField('maxManagedTabs', e.target.value),
                  }),
                  h('span', { className: tabErrors.maxManagedTabs ? 'lmcp-field-error' : 'lmcp-field-hint' },
                    tabErrors.maxManagedTabs
                      ? t(tabErrors.maxManagedTabs)
                      : t(tabCleanupDisabled ? 'advMaxManagedTabsOffHint' : 'advMaxManagedTabsHint'))
                )
              ),
              h('div', { className: 'lmcp-tip' }, t(tabCleanupDisabled ? 'advTabCleanupOffTip' : 'advTabCleanupTip')),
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
          const rtSettings = (cdpInfo && cdpInfo.runtimeSettings && typeof cdpInfo.runtimeSettings === 'object')
            ? cdpInfo.runtimeSettings
            : ((state && state.settings && typeof state.settings === 'object') ? state.settings : {});
          const mentionName = (typeof rtSettings.mcpMentionName === 'string' && rtSettings.mcpMentionName.trim())
            ? rtSettings.mcpMentionName.trim()
            : 'LocalMCP';
          const connectorStatus = normalizeConnectorStatus(cdpInfo && cdpInfo.connectorStatus);
          const auxRouting = (cdpInfo && cdpInfo.auxRouting && typeof cdpInfo.auxRouting === 'object')
            ? cdpInfo.auxRouting
            : { mode: 'auto', provider: '', model: '' };
          const availableAuxModels = (cdpInfo && Array.isArray(cdpInfo.availableAuxModels)) ? cdpInfo.availableAuxModels : [];
          const autoAuxTarget = (cdpInfo && cdpInfo.autoAuxTarget) || '';
          const auxState = resolveAuxModelState(auxRouting, availableAuxModels, cdpInfo && cdpInfo.auxEffectiveTarget, autoAuxTarget);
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
                h('span', { className: 'lmcp-meta' }, t('auxDesc')),
                h(AuxRoutingFallbackNotice, { auxState, t })
              ),
              h('div', { className: 'lmcp-aux-controls' },
                h('select', {
                  className: 'lmcp-select',
                  value: auxRouting.mode || 'auto',
                  disabled: ctrl.busy,
                  'aria-label': t('auxAria'),
                  onChange: (e) => handleAuxModeChange(e.target.value),
                },
                  h('option', { value: 'auto' }, auxState.autoLabel ? t('auxAutoTarget', { target: auxState.autoLabel }) : t('auxAuto')),
                  h('option', { value: 'model', disabled: availableAuxModels.length === 0 }, t('auxModelOption')),
                  h('option', { value: 'tab' }, t('auxTab')),
                  h('option', { value: 'off' }, t('auxOff'))
                ),
                auxRouting.mode === 'model' && (availableAuxModels.length > 0 || auxState.isMissing)
                  ? h('select', {
                      className: 'lmcp-select',
                      value: auxState.configuredKey
                        || (availableAuxModels[0] ? `${availableAuxModels[0].provider}::${availableAuxModels[0].model}` : ''),
                      disabled: ctrl.busy,
                      'aria-label': t('auxModelAria'),
                      onChange: (e) => handleAuxModelChange(e.target.value),
                    },
                      auxState.isMissing
                        ? h('option', { key: auxState.configuredKey, value: auxState.configuredKey, disabled: true },
                            t('auxModelMissingOption', { target: auxState.configuredLabel })
                          )
                        : null,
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
                    : null,
                  ' ',
                  state ? h(ConnectorStatusBadge, { status: connectorStatus, mentionName, t }) : null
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
          const dormantCount = (state && Number.isFinite(Number(state.dormantCount))) ? Number(state.dormantCount) : 0;
          const isExposedHere = Boolean(currentSessionId && exposedSessions.some((s) => s.sessionId === currentSessionId));
          const myBinding = (cdpInfo && cdpInfo.bindings && currentSessionId) ? (cdpInfo.bindings[currentSessionId] || null) : null;
          const isBoundHere = Boolean(myBinding && myBinding.chatUrl);
          const browserStatus = (cdpInfo && cdpInfo.browserStatus) || 'disconnected';
          const browserConnected = browserStatus === 'connected' || browserStatus === 'busy';
          const browserBusy = browserStatus === 'busy';
          const browserInfo = (cdpInfo && cdpInfo.browserInfo && typeof cdpInfo.browserInfo === 'object') ? cdpInfo.browserInfo : null;
          const activeTurnSessionIds = Array.isArray(browserInfo && browserInfo.activeTurnSessionIds)
            ? browserInfo.activeTurnSessionIds.map((id) => String(id))
            : [];
          const browserBusyHere = Boolean(currentSessionId && activeTurnSessionIds.includes(String(currentSessionId)));
          const browserNeedsLogin = browserStatus === 'needs_login';
          const models = (cdpInfo && Array.isArray(cdpInfo.models)) ? cdpInfo.models : [];
          const modelCount = (cdpInfo && typeof cdpInfo.modelCount === 'number') ? cdpInfo.modelCount : models.length;
          const syncStatus = resolveBindingSyncStatus(myBinding);
          const syncMeta = getSyncStatusMeta(syncStatus);
          const isDivergedHere = syncStatus === 'diverged';
          const isSyncBusy = Boolean(syncMeta && syncMeta.transient);
          const isSyncAttention = Boolean(syncMeta && syncMeta.attention);
          const syncToken = (myBinding && typeof myBinding.syncToken === 'string' && myBinding.syncToken.trim())
            ? myBinding.syncToken.trim()
            : '';
          const queuedInput = Boolean(myBinding && myBinding.queuedInput);
          const rawRetryQueueCount = myBinding ? Number(myBinding.retryQueueCount) : 0;
          const retryQueueCount = Number.isFinite(rawRetryQueueCount) && rawRetryQueueCount > 0
            ? Math.floor(rawRetryQueueCount)
            : 0;
          const retryQueueToken = (myBinding && typeof myBinding.retryQueueToken === 'string' && myBinding.retryQueueToken.trim())
            ? myBinding.retryQueueToken.trim()
            : '';
          const revisionCount = (myBinding && Number.isFinite(Number(myBinding.revisionCount)))
            ? Math.max(0, Math.floor(Number(myBinding.revisionCount)))
            : 0;
          const rawSyncMessage = (myBinding && typeof myBinding.syncMessage === 'string') ? myBinding.syncMessage : '';
          const divergenceInfo = (myBinding && myBinding.divergence) || null;
          const responseWait = normalizeResponseWait(myBinding && myBinding.responseWait);
          const detached = normalizeDetached(myBinding && myBinding.detached);
          const canRecoverReply = Boolean(myBinding && myBinding.canRecoverReply);
          const failedFollowup = normalizeFailedFollowup(myBinding && myBinding.failedFollowup);
          const rtSettings = (cdpInfo && cdpInfo.runtimeSettings && typeof cdpInfo.runtimeSettings === 'object')
            ? cdpInfo.runtimeSettings
            : ((state && state.settings && typeof state.settings === 'object') ? state.settings : {});
          const mentionName = (typeof rtSettings.mcpMentionName === 'string' && rtSettings.mcpMentionName.trim())
            ? rtSettings.mcpMentionName.trim()
            : 'LocalMCP';
          const connectorStatus = normalizeConnectorStatus(
            myBinding?.connectorStatus !== undefined && myBinding?.connectorStatus !== null
              ? myBinding.connectorStatus
              : (cdpInfo && cdpInfo.connectorStatus)
          );
          const hasAnyBinding = Boolean(cdpInfo && cdpInfo.bindings && Object.values(cdpInfo.bindings).some((b) => b && b.chatUrl));
          const pendingImageCount = (cdpInfo && cdpInfo.pendingImageCounts && currentSessionId)
            ? Number(cdpInfo.pendingImageCounts[currentSessionId] || 0)
            : 0;
          return {
            cdpInfo,
            exposedSessions,
            exposedCount: exposedSessions.length,
            dormantCount,
            isExposedHere,
            myBinding,
            isBoundHere,
            browserStatus,
            browserConnected,
            browserBusy,
            browserBusyHere,
            browserNeedsLogin,
            models,
            modelCount,
            syncStatus,
            syncMeta,
            isSyncBusy,
            isSyncAttention,
            syncToken,
            queuedInput,
            retryQueueCount,
            retryQueueToken,
            revisionCount,
            rawSyncMessage,
            isDivergedHere,
            divergenceInfo,
            responseWait,
            detached,
            canRecoverReply,
            failedFollowup,
            mentionName,
            connectorStatus,
            hasAnyBinding,
            pendingImageCount,
          };
        }

        // ---- Slot 1: Header Toggle Button ----
        function BridgeHeaderToggleInner(props) {
          const t = useBridgeT();
          const currentSessionId = props && props.sessionId ? String(props.sessionId) : '';
          const [dockOpen, setOpen] = useDockOpen(currentSessionId);
          const [state, setState] = useState(() => bridgeStore.getSnapshot());
          const isGeminiModel = isGeminiModelFromSelection(readModelSelectionProjection(props));

          useEffect(() => bridgeStore.subscribe('slow', (next) => setState(next)), []);

          const info = deriveCdpStatus(state, currentSessionId);

          // Strict per-session dot priority: Red (unavailable) > Amber (conflicts/recovery/login) > Pulsing Blue (busy/transient) > Accent (web_ahead) > Green > None.
          let dotCls = '';
          let statusText = '';
          if (info.syncStatus === 'unavailable') {
            dotCls = 'lmcp-header-dot err';
            statusText = t('headerSyncUnavailable');
          } else if (info.detached) {
            const dv = getDetachedPhaseVisual(info.detached);
            dotCls = dv.headerDotCls;
            statusText = t(dv.headerKey);
          } else if (info.isSyncAttention) {
            dotCls = 'lmcp-header-dot warn';
            statusText = t((info.syncMeta && info.syncMeta.headerKey) || 'headerDivergedStatus');
          } else if (isGeminiModel && info.browserNeedsLogin) {
            dotCls = 'lmcp-header-dot warn';
            statusText = t('headerNeedsLoginStatus');
          } else if (info.isSyncBusy) {
            dotCls = 'lmcp-header-dot busy';
            statusText = t((info.syncMeta && info.syncMeta.headerKey) || 'headerBusyStatus');
          } else if (info.responseWait) {
            dotCls = 'lmcp-header-dot busy';
            statusText = t(WAIT_STAGE_LABEL_KEYS[info.responseWait.stage] || 'waitStageWaiting');
          } else if (info.browserBusyHere) {
            dotCls = 'lmcp-header-dot busy';
            statusText = t('headerBusyStatus');
          } else if (info.syncStatus === 'web_ahead' && info.isBoundHere) {
            dotCls = 'lmcp-header-dot accent';
            statusText = t('headerSyncWebAhead');
          } else if (info.isBoundHere) {
            dotCls = 'lmcp-header-dot';
            statusText = isGeminiModel ? t('headerBoundStatus') : t('headerBoundNativeStatus');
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

        function renderPortalNode(useDocPortal, node) {
          if (!node) return null;
          const Portal = typeof useDocPortal === 'function' ? useDocPortal() : null;
          if (Portal) return h(Portal, null, node);
          if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
            return ReactDOM.createPortal(node, document.body);
          }
          return node;
        }

        function ActivityCallList({ calls, truncated = 0, t }) {
          if (!Array.isArray(calls) || calls.length === 0) {
            return h('div', { className: 'lmcp-modal-hint' }, t('detachedModalToolsEmpty'));
          }
          return h(React.Fragment, null,
            h('ul', { className: 'lmcp-activity-list' },
              calls.map((call) => {
                const statusKey = DETACHED_CALL_STATUS_KEYS[call.status] || 'detachedCallStatusUnknown';
                const dotTone = call.status === 'running'
                  ? 'pulse'
                  : (call.status === 'success' ? 'ok' : (call.status === 'failed' ? 'err' : ''));
                const timeStr = call.startedAt ? formatActivityTime(call.startedAt) : '';
                const durStr = call.durationMs !== null ? formatDetachedDuration(call.durationMs) : '';
                return h('li', { key: call.id, className: 'lmcp-activity-item', 'data-call-status': call.status },
                  h('div', { className: 'lmcp-activity-item-main' },
                    h('span', { className: `lmcp-dot ${dotTone}`, 'aria-hidden': true }),
                    h('span', { className: 'lmcp-activity-name', title: call.name }, call.name)
                  ),
                  h('div', { className: 'lmcp-activity-meta' },
                    h('span', { className: `lmcp-activity-status ${call.status}` }, t(statusKey)),
                    timeStr ? h('span', null, timeStr) : null,
                    durStr ? h('span', null, durStr) : null
                  )
                );
              })
            ),
            truncated > 0
              ? h('div', { className: 'lmcp-modal-hint' }, t('detachedModalTruncated', { count: truncated }))
              : null
          );
        }

        function DetachedStatusRow({
          detached,
          canRecoverHere,
          canResumeHere,
          isBoundHere,
          syncDisabled,
          busy,
          t,
          inCallout = false,
          onResume,
          onViewProgress,
          onViewDetails,
          onRecover,
          onOpenWeb,
          onRecheck,
          onInspect,
          showInspect = false,
        }) {
          if (!detached) return null;
          const visual = getDetachedPhaseVisual(detached);
          const summaryText = buildDetachedSummaryText(detached, t);
          const unverifiedCount = detached.unverified || 0;
          const unverifiedNode = unverifiedCount > 0
            ? h('span', {
                className: 'lmcp-detached-unverified',
                title: t('detachedUnverifiedTip'),
                'data-detached-unverified': String(unverifiedCount),
              }, t('detachedUnverifiedHint', { count: unverifiedCount }))
            : null;

          const openWebAction = isBoundHere
            ? h('button', {
                className: 'lmcp-btn',
                type: 'button',
                disabled: busy,
                onClick: onOpenWeb,
              }, t('syncActionOpenWeb'))
            : null;

          let actions = null;
          if (detached.phase === 'ready') {
            actions = h(React.Fragment, null,
              canRecoverHere || (canResumeHere && !detached.receiving)
                ? h('button', {
                    className: 'lmcp-btn primary',
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: canRecoverHere ? onRecover : onResume,
                  }, t(canRecoverHere ? 'syncActionRecoverReply' : 'detachedActionPreview'))
                : null,
              detached.receiving
                ? h('button', {
                    className: canRecoverHere ? 'lmcp-btn ghost' : 'lmcp-btn',
                    type: 'button',
                    onClick: onViewProgress,
                  }, t('detachedActionViewProgress'))
                : null,
              openWebAction
            );
          } else if (detached.phase === 'unknown') {
            actions = h(React.Fragment, null,
              canRecoverHere
                ? h('button', {
                    className: 'lmcp-btn primary',
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: onRecover,
                  }, t('syncActionRecoverReply'))
                : null,
              isBoundHere
                ? h('button', {
                    className: canRecoverHere ? 'lmcp-btn' : 'lmcp-btn primary',
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: onRecheck,
                  }, t('syncActionRecheck'))
                : null,
              openWebAction,
              showInspect
                ? h('button', {
                    className: 'lmcp-btn ghost',
                    type: 'button',
                    onClick: onInspect,
                  }, t('syncActionInspect'))
                : null
            );
          } else {
            // working | checking | stalled
            const primaryAction = detached.receiving
              ? h('button', {
                  className: 'lmcp-btn primary',
                  type: 'button',
                  onClick: onViewProgress,
                }, t('detachedActionViewProgress'))
              : (canResumeHere
                  ? h('button', {
                      className: 'lmcp-btn primary',
                      type: 'button',
                      disabled: syncDisabled,
                      onClick: onResume,
                    }, t('detachedActionResume'))
                  : (isBoundHere
                      ? h('button', {
                          className: 'lmcp-btn primary',
                          type: 'button',
                          disabled: syncDisabled,
                          onClick: onRecheck,
                        }, t('syncActionRecheck'))
                      : null));
            actions = h(React.Fragment, null, primaryAction, openWebAction);
          }

          return h('div', {
            className: `lmcp-detached-row${inCallout ? ' in-callout' : ''}`,
            role: visual.isAlert ? 'alert' : 'status',
            'aria-live': 'polite',
            'data-detached-phase': detached.phase,
            'data-detached-receiving': detached.receiving ? 'true' : 'false',
          },
            h('div', { className: 'lmcp-detached-left' },
              h('span', { className: visual.dotCls, 'aria-hidden': true }),
              canResumeHere && (detached.count || detached.running || detached.receiving || unverifiedCount)
                ? h('button', { type: 'button', className: 'lmcp-detached-text', 'aria-haspopup': 'dialog',
                    title: `${summaryText} · ${t(detached.receiving ? 'detachedActionViewProgress' : 'detachedActionDetails')}`,
                    onClick: detached.receiving ? onViewProgress : onViewDetails }, summaryText)
                : h('span', { className: 'lmcp-detached-text', title: summaryText }, summaryText),
              unverifiedNode
            ),
            h('div', { className: 'lmcp-dock-right' }, actions)
          );
        }

        function ActivityPreviewModal({
          modal,
          detached,
          canRecoverHere,
          syncDisabled,
          busy,
          t,
          lang,
          replyPreviewNode,
          onClose,
          onPause,
          onResume,
          onRecover,
          onOpenWeb,
          onRefreshState,
        }) {
          const useDocPortal = useContext(PortalContext);
          const open = Boolean(modal && modal.open);
          const sessionId = modal ? modal.sessionId : '';
          const bindingKey = modal ? modal.bindingKey : '';
          const syncToken = modal ? modal.syncToken : '';
          const live = Boolean(modal && modal.live);
          const openerEl = modal ? modal.openerEl : null;

          const [activity, setActivity] = useState(null);
          const [loading, setLoading] = useState(false);
          const [error, setError] = useState('');
          const dialogRef = useRef(null);
          const closeBtnRef = useRef(null);
          const pollEpochRef = useRef(0);
          const prevSnapshotRef = useRef(null);
          const openerRef = useRef(null);
          const titleId = `lmcp-activity-modal-title-${sessionId || 's'}`;

          // Reset snapshot when target session/binding/token changes
          const modalTargetKey = `${sessionId}::${bindingKey}::${syncToken}`;
          const prevTargetKeyRef = useRef(modalTargetKey);
          useEffect(() => {
            if (prevTargetKeyRef.current !== modalTargetKey) {
              prevTargetKeyRef.current = modalTargetKey;
              setActivity(null);
              setError('');
              prevSnapshotRef.current = null;
            }
          }, [modalTargetKey]);

          // Focus entry & restoration + Escape / Tab trap
          useEffect(() => {
            if (!open) return undefined;
            const activeEl = (typeof document !== 'undefined' && document.activeElement) ? document.activeElement : null;
            openerRef.current = openerEl || activeEl;
            const targetFocus = closeBtnRef.current || dialogRef.current;
            if (targetFocus && typeof targetFocus.focus === 'function') {
              try { targetFocus.focus(); } catch (_) {}
            }

            const onKeyDown = (e) => {
              if (!e) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                onClose();
                return;
              }
              if (e.key === 'Tab' && dialogRef.current && typeof dialogRef.current.querySelectorAll === 'function') {
                const focusables = Array.from(dialogRef.current.querySelectorAll(
                  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
                ));
                if (focusables.length === 0) return;
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                const cur = typeof document !== 'undefined' ? document.activeElement : null;
                if (e.shiftKey && cur === first) {
                  e.preventDefault();
                  if (typeof last.focus === 'function') last.focus();
                } else if (!e.shiftKey && cur === last) {
                  e.preventDefault();
                  if (typeof first.focus === 'function') first.focus();
                }
              }
            };

            if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
              window.addEventListener('keydown', onKeyDown, true);
            }
            return () => {
              if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('keydown', onKeyDown, true);
              }
              const toRestore = openerRef.current;
              openerRef.current = null;
              if (toRestore && typeof toRestore.focus === 'function') {
                try { toRestore.focus(); } catch (_) {}
              }
            };
          }, [open, onClose, openerEl]);

          // Details follow tool transitions without opting into reply text.
          const toolKey = detached ? [detached.phase, detached.running, detached.count, detached.failed].join('/') : '';
          useEffect(() => {
            if (!open || !sessionId || !syncToken) return undefined;
            let active = true;
            let timerId = null;
            let inFlight = false;
            const myEpoch = ++pollEpochRef.current;

            const clearPoll = () => {
              if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
              }
            };

            const scheduleNext = () => {
              clearPoll();
              if (!active || !live) return;
              if (typeof document !== 'undefined' && document.hidden) return;
              timerId = setTimeout(() => {
                timerId = null;
                fetchOnce();
              }, 1500);
            };

            const fetchOnce = async () => {
              if (!active || inFlight) return;
              if (typeof document !== 'undefined' && document.hidden) return;
              const face = readFace(ctx);
              if (!face || typeof face.getCdpActivity !== 'function') {
                if (active && pollEpochRef.current === myEpoch) setError(t('bridgeNotReady'));
                return;
              }
              inFlight = true;
              setLoading(true);
              try {
                const raw = unwrapRemote(await face.getCdpActivity({ sessionId, syncToken }));
                if (!active || pollEpochRef.current !== myEpoch) return;
                const normalized = normalizeCdpActivity(raw);
                if (!normalized) {
                  setActivity(null);
                  setError(t('detachedActivityLoadFailed'));
                  return;
                }
                const prev = prevSnapshotRef.current;
                prevSnapshotRef.current = normalized;
                setError('');
                setActivity(normalized);
                if (normalized.phase === 'ready' && prev?.phase !== 'ready') {
                  if (typeof onRefreshState === 'function') onRefreshState();
                }
                if (normalized.phase !== 'ready' && normalized.receiving) scheduleNext();
              } catch (err) {
                if (!active || pollEpochRef.current !== myEpoch) return;
                const errKey = resolveSyncErrorKey(err && err.code)
                  || resolveSyncErrorKey(err && err.message ? String(err.message) : '');
                const safeErr = errKey
                  ? t(errKey)
                  : pickLocalizedSyncMessage(err && err.message ? String(err.message) : '', lang);
                setActivity(null);
                setError(safeErr || t('detachedActivityLoadFailed'));
                scheduleNext();
              } finally {
                inFlight = false;
                if (active && pollEpochRef.current === myEpoch) setLoading(false);
              }
            };

            const onVisibility = () => {
              if (typeof document !== 'undefined' && document.hidden) clearPoll();
              else if (active && !inFlight) fetchOnce();
            };

            if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
              document.addEventListener('visibilitychange', onVisibility);
            }
            fetchOnce();

            return () => {
              active = false;
              clearPoll();
              if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                document.removeEventListener('visibilitychange', onVisibility);
              }
            };
          }, [open, sessionId, bindingKey, syncToken, live, toolKey, lang, t, onRefreshState]);

          if (!open) return null;

          const effectivePhase = activity ? activity.phase : (detached ? detached.phase : 'unknown');
          const effectiveReceiving = Boolean(live && activity ? activity.receiving : (live && detached ? detached.receiving : false));
          const isReady = effectivePhase === 'ready';
          const unverifiedCount = Math.max(
            activity ? activity.unverified : 0,
            detached ? detached.unverified : 0
          );
          const calls = activity ? activity.calls : [];
          const truncated = activity ? activity.truncated : 0;
          const showLivePreview = Boolean(effectiveReceiving && !error && !replyPreviewNode);
          const modalVisual = getDetachedPhaseVisual({ phase: effectivePhase, receiving: effectiveReceiving });

          const node = h('div', {
            className: 'lmcp-modal-backdrop',
            onClick: (e) => {
              if (e && e.target === e.currentTarget) onClose();
            },
          },
            h('div', {
              ref: dialogRef,
              className: 'lmcp-modal-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-labelledby': titleId,
              tabIndex: -1,
            },
              h('div', { className: 'lmcp-modal-head' },
                h('div', { className: 'lmcp-modal-title-wrap' },
                  h('span', { className: modalVisual.dotCls, 'aria-hidden': true }),
                  h('h2', { id: titleId, className: 'lmcp-modal-title' },
                    t(effectiveReceiving ? 'detachedModalTitleReceiving' : 'detachedModalTitleDetails')
                  )
                ),
                h('button', {
                  ref: closeBtnRef,
                  className: 'lmcp-chevron-btn',
                  type: 'button',
                  'aria-label': t('detachedModalClose'),
                  onClick: onClose,
                }, '×')
              ),
              h('div', { className: 'lmcp-modal-body' },
                h('div', { className: 'lmcp-modal-hint' }, t('detachedModalCloseHint')),
                error
                  ? h('div', { className: 'lmcp-modal-banner err', role: 'alert' }, error)
                  : null,
                unverifiedCount > 0
                  ? h('div', {
                      className: 'lmcp-modal-banner warn',
                      role: 'status',
                      'data-detached-unverified': String(unverifiedCount),
                    }, `${t('detachedUnverifiedHint', { count: unverifiedCount })} · ${t('detachedUnverifiedTip')}`)
                  : null,
                isReady
                  ? h('div', { className: 'lmcp-modal-banner ok', role: 'status' }, t(canRecoverHere ? 'detachedModalReadyHint' : 'detachedModalReadOnlyHint'))
                  : (!effectiveReceiving && !live && ['working', 'checking', 'stalled'].includes(effectivePhase)
                      ? h('div', { className: 'lmcp-modal-banner', role: 'status' }, t('detachedModalPausedHint'))
                      : null),
                showLivePreview
                  ? h('div', { className: 'lmcp-modal-section' },
                      h('div', { className: 'lmcp-modal-section-head' },
                        h('span', { className: 'lmcp-modal-section-title' }, t('detachedModalLivePreviewLabel'))
                      ),
                      h('pre', { className: 'lmcp-modal-preview-text', 'data-live-preview': 'true' },
                        activity?.replyText || t('detachedModalWaitingText')
                      )
                    )
                  : null,
                replyPreviewNode || null,
                h('div', { className: 'lmcp-modal-section' },
                  h('div', { className: 'lmcp-modal-section-head' },
                    h('span', { className: 'lmcp-modal-section-title' },
                      `${t('detachedModalToolsTitle')} (${calls.length})`
                    ),
                    loading && !activity
                      ? h('span', { className: 'lmcp-modal-hint' }, t('detachedModalLoading'))
                      : null
                  ),
                  h(ActivityCallList, { calls, truncated, t })
                )
              ),
              h('div', { className: 'lmcp-modal-foot' },
                isReady && canRecoverHere && !replyPreviewNode
                  ? h('button', {
                      className: 'lmcp-btn primary',
                      type: 'button',
                      disabled: syncDisabled,
                      onClick: onRecover,
                    }, t('syncActionRecoverReply'))
                  : null,
                effectiveReceiving
                  ? h('button', {
                      className: 'lmcp-btn',
                      type: 'button',
                      disabled: busy,
                      onClick: onPause,
                    }, t('detachedActionPause'))
                  : (['working', 'checking', 'stalled', 'ready'].includes(effectivePhase) && syncToken && !replyPreviewNode
                      ? h('button', {
                          className: 'lmcp-btn primary',
                          type: 'button',
                          disabled: syncDisabled,
                          onClick: onResume,
                        }, t(isReady ? 'detachedActionPreview' : 'detachedActionResume'))
                      : null),
                h('button', {
                  className: 'lmcp-btn',
                  type: 'button',
                  disabled: busy,
                  onClick: onOpenWeb,
                }, t('syncActionOpenWeb')),
                h('button', {
                  className: 'lmcp-btn ghost',
                  type: 'button',
                  onClick: onClose,
                }, t('detachedModalClose'))
              )
            )
          );

          return renderPortalNode(useDocPortal, node);
        }

        // ---- Slot 7: Conversation Turn Tail (Recovered Tools, default collapsed) ----
        function RecoveredToolsTurnTailInner(props) {
          const t = useBridgeT();
          const sessionId = props && props.sessionId ? String(props.sessionId) : '';
          const seq = props && props.seq !== undefined && props.seq !== null ? Number(props.seq) : NaN;
          const match = selectRecoveredTools(bridgeStore.getSnapshot(), sessionId, seq);
          const [, refreshRecord] = useState(0);
          const [open, setOpen] = useState(false);
          const [loading, setLoading] = useState(false);
          const [error, setError] = useState('');
          const [loaded, setLoaded] = useState(null); // { key, calls, truncated }
          const toggleRef = useRef(null);
          const reqSeqRef = useRef(0);
          const mountedRef = useRef(true);

          // Most turns never have a record. Do not rerender the entire transcript
          // when a poll updates an unrelated binding or a tool in progress.
          useEffect(() => {
            mountedRef.current = true;
            let previous = match;
            const unsub = bridgeStore.subscribePassive((next) => {
              const record = selectRecoveredTools(next, sessionId, seq);
              if (previous?.id === record?.id && previous?.count === record?.count && previous?.failed === record?.failed) return;
              previous = record;
              refreshRecord(n => n + 1);
            });
            return () => {
              mountedRef.current = false;
              unsub();
            };
          }, [sessionId, seq]);

          const recordKey = match ? `${sessionId}::${match.id}` : '';
          const activeKeyRef = useRef(recordKey);
          activeKeyRef.current = recordKey;

          useEffect(() => {
            setOpen(false);
            setError('');
            setLoading(false);
            setLoaded((prev) => (prev && prev.key === recordKey ? prev : null));
          }, [recordKey]);

          const loadCalls = useCallback(async () => {
            if (!match || !sessionId) return;
            const myKey = `${sessionId}::${match.id}`;
            const myReq = ++reqSeqRef.current;
            const face = readFace(ctx);
            if (!face || typeof face.getCdpActivity !== 'function') {
              setError(t('bridgeNotReady'));
              return;
            }
            setLoading(true);
            setError('');
            try {
              const raw = unwrapRemote(await face.getCdpActivity({ sessionId, id: match.id }));
              if (!mountedRef.current || reqSeqRef.current !== myReq || activeKeyRef.current !== myKey) return;
              const normalized = normalizeCdpActivity(raw);
              if (!normalized) {
                setError(t('detachedActivityLoadFailed'));
                return;
              }
              setLoaded({ key: myKey, calls: normalized.calls, truncated: normalized.truncated });
            } catch (err) {
              if (!mountedRef.current || reqSeqRef.current !== myReq || activeKeyRef.current !== myKey) return;
              const errKey = resolveSyncErrorKey(err && err.code)
                || resolveSyncErrorKey(err && err.message ? String(err.message) : '');
              const safeErr = errKey
                ? t(errKey)
                : pickLocalizedSyncMessage(err && err.message ? String(err.message) : '', readActiveLang());
              setError(safeErr || t('detachedActivityLoadFailed'));
            } finally {
              if (mountedRef.current && reqSeqRef.current === myReq && activeKeyRef.current === myKey) {
                setLoading(false);
              }
            }
          }, [match ? match.id : '', sessionId, t]);

          if (!match) return null;

          const panelId = `lmcp-turn-tools-${sessionId}-${match.id}`;
          const isLoaded = Boolean(loaded && loaded.key === recordKey);
          const toggleLabel = match.failed > 0
            ? t('recoveredToolsToggleFailed', { count: match.count, failed: match.failed })
            : t('recoveredToolsToggleCount', { count: match.count });

          const handleToggle = () => {
            if (open) {
              setOpen(false);
              return;
            }
            setOpen(true);
            if (!isLoaded && !loading) {
              loadCalls();
            }
          };

          const handlePanelKeyDown = (e) => {
            if (e && e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
              if (toggleRef.current && typeof toggleRef.current.focus === 'function') {
                try { toggleRef.current.focus(); } catch (_) {}
              }
            }
          };

          return h('div', {
            className: 'lmcp-turn-tools',
            'data-recovered-tools-id': match.id,
            'data-seq': String(match.seq),
          },
            h('button', {
              ref: toggleRef,
              className: 'lmcp-turn-tools-toggle',
              type: 'button',
              'aria-expanded': open ? 'true' : 'false',
              'aria-controls': panelId,
              onClick: handleToggle,
            },
              renderChevronIcon(open),
              h('span', null, toggleLabel)
            ),
            open
              ? h('div', {
                  id: panelId,
                  className: 'lmcp-turn-tools-panel',
                  role: 'region',
                  'aria-label': t('recoveredToolsRegionAria'),
                  onKeyDown: handlePanelKeyDown,
                },
                  loading
                    ? h('div', { className: 'lmcp-modal-hint' }, t('detachedModalLoading'))
                    : (error
                        ? h('div', { className: 'lmcp-modal-banner err', role: 'alert' },
                            h('span', null, error),
                            h('button', {
                              className: 'lmcp-btn ghost',
                              type: 'button',
                              onClick: loadCalls,
                            }, t('recoveredToolsRetry'))
                          )
                        : (isLoaded
                            ? h(ActivityCallList, { calls: loaded.calls, truncated: loaded.truncated, t })
                            : h('div', { className: 'lmcp-modal-hint' }, t('recoveredToolsEmpty'))))
                )
              : null
          );
        }

        function RecoveredToolsTurnTail(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(RecoveredToolsTurnTailInner, props)
          );
        }

        function ResponseWaitStrip({ wait, t, busy, onStop, className = 'lmcp-dock-inline-strip' }) {
          const waitId = wait ? wait.id : '';
          const startedAt = wait ? wait.startedAt : 0;
          const waitKey = waitId ? `${waitId}:${startedAt}` : '';
          const [nowMs, setNowMs] = useState(() => Date.now());
          const prevKeyRef = useRef(waitKey);

          useEffect(() => {
            if (!waitId) {
              prevKeyRef.current = '';
              return undefined;
            }
            if (prevKeyRef.current !== waitKey) {
              prevKeyRef.current = waitKey;
              setNowMs(Date.now());
            }
            let active = true;
            let timerId = null;
            const scheduleTick = () => {
              timerId = setTimeout(() => {
                timerId = null;
                if (!active) return;
                setNowMs(Date.now());
                scheduleTick();
              }, 1000);
            };
            scheduleTick();
            return () => {
              active = false;
              if (timerId !== null) {
                clearTimeout(timerId);
                timerId = null;
              }
            };
          }, [waitId, waitKey]);

          if (!wait) return null;
          const stageLabel = t(WAIT_STAGE_LABEL_KEYS[wait.stage] || 'waitStageWaiting');
          const elapsedText = formatWaitElapsed(startedAt, nowMs);
          return h('div', { className, role: 'status', 'aria-live': 'polite' },
            h('div', { className: 'lmcp-dock-left' },
              h('span', { className: 'lmcp-dot pulse', 'aria-hidden': true }),
              h('span', { className: 'lmcp-meta' }, stageLabel),
              h('span', { className: 'lmcp-wait-elapsed' }, elapsedText)
            ),
            h('div', { className: 'lmcp-dock-right' },
              h('button', {
                className: 'lmcp-btn',
                type: 'button',
                disabled: busy,
                title: t('waitStopTip'),
                onClick: onStop,
              }, t('waitStopAction'))
            )
          );
        }

        // ---- Slot 2: Conversation Input Dock ----
        function BridgeDockWidgetInner(props) {
          const currentSessionId = props && props.sessionId ? String(props.sessionId) : '';
          const [dockOpen, setDockOpenForSession] = useDockOpen(currentSessionId);
          const [expanded, setExpanded] = useState(() => consumeDockExpandOnOpen(currentSessionId));
          const [activeTab, setActiveTab] = useState(() => consumeDockTabOnOpen(currentSessionId) || 'chat');
          const [replyPreview, setReplyPreview] = useState(null);
          const [activityModal, setActivityModal] = useState({
            open: false,
            sessionId: '',
            bindingKey: '',
            syncToken: '',
            openedFromToken: '',
            live: false,
            openerEl: null,
          });
          const modelSelection = readModelSelectionProjection(props);
          const selectedModel = readActiveSelection(modelSelection);
          const isGeminiModel = selectedModel?.provider === GEMINI_PROVIDER_ID;
          const isBlank = useIsBlankSession(props);

          const tier = (dockOpen && expanded) ? 'fast' : ((dockOpen || isGeminiModel) ? 'normal' : 'slow');
          const ctrl = useBridgeController(tier, { sessionId: currentSessionId });
          const t = ctrl.t;
          const state = ctrl.state;
          const info = deriveCdpStatus(state, currentSessionId);
          const navAvailable = hasPluginNavigation();
          const modelCheck = resolveMatchingModelCheck(info.cdpInfo, currentSessionId, selectedModel);
          const modelCheckFeedback = ['tab_unresponsive', 'model_unverified'].includes(info.syncStatus)
            ? null : formatModelCheckFeedback(modelCheck, t, ctrl.lang);
          const modelSelectionKey = (selectedModel && selectedModel.provider === GEMINI_PROVIDER_ID && selectedModel.model)
            ? `${selectedModel.provider}::${selectedModel.model}::${selectedModel.reasoningEffort}`
            : '';
          const lastSelectionRef = useRef({ initialized: false, sessionId: '', key: '' });

          useEffect(() => {
            const prev = lastSelectionRef.current;
            if (!prev.initialized || prev.sessionId !== currentSessionId) {
              lastSelectionRef.current = { initialized: true, sessionId: currentSessionId, key: modelSelectionKey };
              return undefined;
            }
            if (prev.key === modelSelectionKey) return undefined;
            lastSelectionRef.current = { initialized: true, sessionId: currentSessionId, key: modelSelectionKey };
            if (!modelSelectionKey) return undefined;
            const t1 = setTimeout(() => {
              if (typeof document === 'undefined' || !document.hidden) ctrl.refresh();
            }, 400);
            const t2 = setTimeout(() => {
              if (typeof document === 'undefined' || !document.hidden) ctrl.refresh();
            }, 2000);
            return () => {
              clearTimeout(t1);
              clearTimeout(t2);
            };
          }, [currentSessionId, modelSelectionKey, ctrl.refresh]);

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

          // Safety: disarm any pending two-step confirmation when switching session, collapsing, or sync state changes.
          useEffect(() => {
            ctrl.cancelConfirm();
          }, [currentSessionId, info.syncStatus, info.syncToken, info.retryQueueCount, info.retryQueueToken, info.failedFollowup ? info.failedFollowup.id : '', dockOpen, expanded, ctrl.cancelConfirm]);

          const bindingKey = info.myBinding
            ? `${info.myBinding.chatUrl || ''}:${info.myBinding.alias || ''}`
            : '';
          const previewKey = JSON.stringify([currentSessionId, bindingKey, info.syncToken]);
          const currentPreviewKey = useRef(previewKey);
          currentPreviewKey.current = previewKey;
          const currentSessionRef = useRef(currentSessionId);
          currentSessionRef.current = currentSessionId;
          const currentBindingKeyRef = useRef(bindingKey);
          currentBindingKeyRef.current = bindingKey;
          useEffect(() => {
            setReplyPreview(null);
          }, [currentSessionId, bindingKey, info.syncToken]);

          const closeActivityModal = useCallback(() => {
            setActivityModal((prev) => (prev.open ? { ...prev, open: false, live: false, openerEl: null } : prev));
          }, []);

          // Close live activity modal on session switch, binding change, or unexpected syncToken change.
          useEffect(() => {
            setActivityModal((prev) => {
              if (!prev.open) return prev;
              const sessionChanged = prev.sessionId !== currentSessionId;
              const bindingChanged = prev.bindingKey !== bindingKey;
              const tokenCleared = Boolean(prev.syncToken) && !info.syncToken;
              const tokenChanged = info.syncToken !== prev.syncToken && info.syncToken !== prev.openedFromToken;
              if (sessionChanged || bindingChanged || tokenCleared || tokenChanged) {
                return { open: false, sessionId: '', bindingKey: '', syncToken: '', openedFromToken: '', live: false, openerEl: null };
              }
              return prev;
            });
          }, [currentSessionId, bindingKey, info.syncToken]);

          const openActivityModal = useCallback((liveMode) => {
            if (!currentSessionId || !info.syncToken) return;
            const openerEl = (typeof document !== 'undefined' && document.activeElement) ? document.activeElement : null;
            setActivityModal({
              open: true,
              sessionId: currentSessionId,
              bindingKey,
              syncToken: info.syncToken,
              openedFromToken: info.syncToken,
              live: Boolean(liveMode),
              openerEl,
            });
          }, [currentSessionId, bindingKey, info.syncToken]);

          const hideRawSyncDetail = info.syncStatus === 'tab_unresponsive' || info.syncStatus === 'model_unverified' || info.retryQueueCount > 0;
          const safeSyncDetail = hideRawSyncDetail ? '' : pickLocalizedSyncMessage(info.rawSyncMessage, ctrl.lang);
          const syncDisabled = ctrl.busy || info.isSyncBusy || info.browserBusyHere;
          const isFirstDeliveryUnknown = !info.isBoundHere && info.syncStatus === 'delivery_unknown';
          const isFirstDeliveryAttention = !info.isBoundHere && (info.syncStatus === 'delivery_unknown' || info.syncStatus === 'interrupted');
          const canRecoverHere = Boolean(info.canRecoverReply && info.myBinding && currentSessionId);
          const canResumeHere = Boolean(info.myBinding && currentSessionId && info.syncToken);
          const confirmKey = (kind) => `${currentSessionId || 'global'}:${info.syncStatus || 'none'}:${info.syncToken || 'notoken'}:${info.failedFollowup ? info.failedFollowup.id : 'nofollowup'}:${kind}`;
          const isConfirmArmed = (kind) => ctrl.confirmAction === confirmKey(kind);

          const handleSyncAction = async (mode, overrideSyncToken = '') => {
            if (!currentSessionId) return;
            const callSessionId = currentSessionId;
            const callBindingKey = bindingKey;
            const callSyncToken = overrideSyncToken || info.syncToken || '';
            const openerEl = (typeof document !== 'undefined' && document.activeElement) ? document.activeElement : null;
            const payload = { sessionId: callSessionId, mode };
            if ((mode === 'merge' || mode === 'accept_revision' || mode === 'retry_delivery' || mode === 'rebind_fresh' || mode === 'dsh_wins' || mode === 'recover_reply' || mode === 'resume_reply' || mode === 'pause_reply') && callSyncToken) {
              payload.syncToken = callSyncToken;
            }
            const res = await ctrl.runAction((f) => f.syncCdpSession(payload));
            const action = res && res.cdpAction && typeof res.cdpAction === 'object' ? res.cdpAction : null;
            if (currentSessionRef.current !== callSessionId || currentBindingKeyRef.current !== callBindingKey) return;
            const resBinding = res && res.cdp && res.cdp.bindings ? res.cdp.bindings[callSessionId] : null;
            const resBindingKey = resBinding
              ? `${resBinding.chatUrl || ''}:${resBinding.alias || ''}`
              : callBindingKey;
            if (resBindingKey !== callBindingKey) return;
            const nextSyncToken = (resBinding && typeof resBinding.syncToken === 'string' && resBinding.syncToken.trim())
              ? resBinding.syncToken.trim()
              : callSyncToken;

            if (action && action.kind === 'sync') {
              if (action.status === 'reply_receiving' && action.ok !== false) {
                setActivityModal({
                  open: true,
                  sessionId: callSessionId,
                  bindingKey: callBindingKey,
                  syncToken: nextSyncToken,
                  openedFromToken: callSyncToken,
                  live: true,
                  openerEl,
                });
                return;
              }
              if (action.status === 'reply_paused' && action.ok !== false) {
                setActivityModal((prev) => (
                  prev.open && prev.sessionId === callSessionId && prev.bindingKey === callBindingKey
                    ? { ...prev, live: false, syncToken: nextSyncToken }
                    : prev
                ));
                return;
              }
            }
            if (currentPreviewKey.current !== previewKey) return;
            if (action && action.kind === 'sync') {
              if (action.status === 'reply_preview') {
                const previewText = typeof action.replyText === 'string' ? action.replyText : '';
                setReplyPreview({ key: previewKey, text: previewText, open: true });
                if (!dockOpen && !activityModal.open) setDockOpenForSession(true, { expand: true, tab: 'chat' });
              } else if (mode === 'recover_reply' || action.status === 'reply_recovered' || action.status === 'rebound_fresh' || action.status === 'dsh_wins') {
                setReplyPreview(null);
                if (action.status === 'reply_recovered') {
                  closeActivityModal();
                }
              }
            }
          };

          const handleStopWaiting = () => {
            if (!currentSessionId || !info.responseWait) return;
            ctrl.runAction((f) => f.syncCdpSession({
              sessionId: currentSessionId,
              mode: 'stop_waiting',
              waitId: info.responseWait.id,
            }));
          };

          const handleResumeInput = () => {
            if (!currentSessionId || info.retryQueueCount !== 1 || !info.retryQueueToken) return;
            ctrl.runAction((f) => f.syncCdpSession({
              sessionId: currentSessionId,
              mode: 'resume_input',
              waitId: info.retryQueueToken,
            }));
          };

          const handleFollowupAction = (mode) => {
            if (!currentSessionId || !info.failedFollowup) return;
            ctrl.runAction((f) => f.syncCdpSession({
              sessionId: currentSessionId,
              mode,
              waitId: info.failedFollowup.id,
            }));
          };

          const renderDockNoticeStrip = () => h(NoticeStrip, {
            notice: ctrl.notice,
            tone: ctrl.noticeTone,
            onDismiss: ctrl.dismissNotice,
            t,
            variant: 'inline',
          });

          const renderReplyPreview = () => {
            if (replyPreview?.key !== previewKey) return null;
            const isOpen = Boolean(replyPreview.open);
            return h('div', { className: 'lmcp-reply-preview', role: 'region', 'aria-label': t('syncReplyPreviewTitle') },
              h('div', { className: 'lmcp-reply-preview-head' },
                h('span', { className: 'lmcp-reply-preview-label' }, t('syncReplyPreviewHint')),
                h('button', {
                  className: 'lmcp-btn ghost',
                  type: 'button',
                  'aria-expanded': isOpen ? 'true' : 'false',
                  onClick: () => setReplyPreview((prev) => (prev ? { ...prev, open: !prev.open } : prev)),
                }, t(isOpen ? 'syncReplyPreviewCollapse' : 'syncReplyPreviewExpand'))
              ),
              isOpen
                ? h('pre', { className: 'lmcp-reply-preview-text' }, replyPreview.text)
                : null
            );
          };

          const renderSyncPill = () => {
            if (!info.syncMeta || (!info.isBoundHere && !info.isSyncAttention && !info.isSyncBusy)) return null;
            const pillTone = info.syncMeta.tone || 'idle';
            const dotTone = pillTone === 'busy'
              ? 'pulse'
              : (pillTone === 'ok' ? 'ok' : (pillTone === 'warn' ? 'warn' : (pillTone === 'err' ? 'err' : (pillTone === 'accent' ? 'accent' : ''))));
            const pillLabel = t(info.syncMeta.labelKey);
            const showRev = info.syncStatus === 'history_edited' && info.revisionCount > 0;
            return h('span', { className: `lmcp-sync-pill ${pillTone}`, title: safeSyncDetail || pillLabel },
              h('span', { className: `lmcp-dot ${dotTone}`, 'aria-hidden': true }),
              pillLabel,
              showRev ? ` · ${t('syncRevBadge', { count: info.revisionCount })}` : null
            );
          };

          const renderDetachedRow = ({ inCallout = false, showInspect = false } = {}) => {
            if (!info.detached) return null;
            return h(DetachedStatusRow, {
              detached: info.detached,
              canRecoverHere,
              canResumeHere,
              isBoundHere: info.isBoundHere,
              syncDisabled,
              busy: ctrl.busy,
              t,
              inCallout,
              showInspect,
              onResume: () => handleSyncAction('resume_reply'),
              onViewProgress: () => openActivityModal(true),
              onViewDetails: () => openActivityModal(false),
              onRecover: () => handleSyncAction('recover_reply'),
              onOpenWeb: () => ctrl.runAction((f) => f.focusCdpTab({ sessionId: currentSessionId })),
              onRecheck: () => handleSyncAction('pull'),
              onInspect: () => setDockOpenForSession(true, { expand: true, tab: 'chat' }),
            });
          };

          const renderActivityModal = () => h(ActivityPreviewModal, {
            modal: activityModal,
            detached: info.detached,
            canRecoverHere,
            syncDisabled,
            busy: ctrl.busy,
            t,
            lang: ctrl.lang,
            replyPreviewNode: renderReplyPreview(),
            onClose: closeActivityModal,
            onPause: () => handleSyncAction('pause_reply', activityModal.syncToken),
            onResume: () => handleSyncAction('resume_reply', activityModal.syncToken),
            onRecover: () => handleSyncAction('recover_reply', activityModal.syncToken),
            onOpenWeb: () => ctrl.runAction((f) => f.focusCdpTab({ sessionId: activityModal.sessionId || currentSessionId })),
            onRefreshState: ctrl.refresh,
          });

          const withActivityModal = (content) => (
            activityModal.open
              ? h(React.Fragment, null, content, renderActivityModal())
              : content
          );

          const hasRetryQueue = info.retryQueueCount > 0;
          const isHealthySyncStatus = !info.syncStatus || ['in_sync', 'dsh_ahead', 'unknown'].includes(info.syncStatus);
          const canResumeSingleRetry = Boolean(
            info.retryQueueCount === 1
            && info.retryQueueToken
            && isGeminiModel
            && info.myBinding
            && currentSessionId
            && isHealthySyncStatus
          );
          const waitingForRetryQueue = hasRetryQueue && Boolean(info.myBinding && currentSessionId) && isHealthySyncStatus;
          const waitingForCheck = !hasRetryQueue && info.queuedInput && info.isBoundHere && ['in_sync', 'dsh_ahead', 'unknown'].includes(info.syncStatus);
          const webRecheck = ['incomplete', 'delivery_unmatched', 'web_busy'].includes(info.syncStatus);
          const getQueuedHintText = () => {
            if (info.retryQueueCount > 1) return t('syncRetryQueueMultiHint', { count: info.retryQueueCount });
            if (info.retryQueueCount === 1) return t('syncRetryQueueSingleBlockedHint');
            if (info.queuedInput && (info.syncStatus === 'tab_unresponsive' || info.syncStatus === 'model_unverified')) {
              return t('syncQueuedInputHintNoAuto');
            }
            if (info.queuedInput) return t('syncQueuedInputHint');
            return '';
          };
          const renderSyncCallout = () => {
            const st = info.syncStatus;
            if (waitingForRetryQueue) {
              const isMulti = info.retryQueueCount > 1;
              const desc = isMulti
                ? t('syncRetryQueueMultiHint', { count: info.retryQueueCount })
                : t(!isGeminiModel ? 'syncRetryQueueSwitch' : canResumeSingleRetry ? 'syncRetryQueueSingleHint' : 'syncRetryQueueSingleNoTokenHint');
              return h('div', {
                className: `lmcp-sync-callout ${isMulti ? 'warn' : 'info'}`,
                role: isMulti ? 'alert' : 'status',
                'data-retry-queue-count': String(info.retryQueueCount),
              },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: `lmcp-dot ${isMulti ? 'warn' : 'accent'}`, 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' },
                    isMulti ? t('syncRetryQueueMultiTitle', { count: info.retryQueueCount }) : t('syncRetryQueueSingleTitle')
                  )
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, desc),
                h('div', { className: 'lmcp-diverge-actions' },
                  canResumeSingleRetry
                    ? h('button', {
                        className: 'lmcp-btn primary',
                        type: 'button',
                        disabled: syncDisabled,
                        onClick: handleResumeInput,
                      }, t('syncRetryQueueResumeOne'))
                    : null,
                  info.isBoundHere && currentSessionId
                    ? h('button', {
                        className: 'lmcp-btn',
                        type: 'button',
                        disabled: syncDisabled,
                        onClick: () => handleSyncAction('pull'),
                      }, t('syncActionRecheck'))
                    : null
                )
              );
            }
            if (waitingForCheck) return h('div', { className: 'lmcp-sync-callout info', role: 'status' },
              h('div', { className: 'lmcp-sync-callout-head' },
                h('span', { className: 'lmcp-dot accent', 'aria-hidden': true }),
                h('span', { className: 'lmcp-sync-callout-title' }, t('syncQueueReady'))
              ),
              h('div', { className: 'lmcp-diverge-actions' },
                h('button', { className: 'lmcp-btn primary', type: 'button', disabled: syncDisabled,
                  onClick: () => handleSyncAction('pull') }, t('syncQueueResume'))
              ));
            if (info.detached && st !== 'unavailable') {
              const dv = getDetachedPhaseVisual(info.detached);
              const isUnknownDetached = info.detached.phase === 'unknown';
              const armedRetry = isConfirmArmed('retry_delivery');
              const cancelBtnUnknown = (kind) => (
                isConfirmArmed(kind)
                  ? h('button', {
                      className: 'lmcp-btn ghost',
                      type: 'button',
                      disabled: ctrl.busy,
                      onClick: () => ctrl.cancelConfirm(),
                    }, t('cancel'))
                  : null
              );
              const rebindFreshUnknown = () => {
                if (hasRetryQueue) return null;
                const armed = isConfirmArmed('rebind_fresh');
                return h(React.Fragment, null,
                  h('button', {
                    className: `lmcp-btn ${armed ? 'danger-confirm' : 'ghost'}`,
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: () => ctrl.armOrRunConfirm(confirmKey('rebind_fresh'), () => handleSyncAction('rebind_fresh')),
                  }, armed ? t('syncBtnRebindFreshConfirm') : t('syncBtnRebindFresh')),
                  cancelBtnUnknown('rebind_fresh')
                );
              };
              const calloutTone = dv.isAlert ? 'warn' : 'info';
              const detachedQueuedHint = getQueuedHintText();
              return h('div', {
                className: `lmcp-sync-callout ${calloutTone}`,
                'data-detached-callout': info.detached.phase,
              },
                renderDetachedRow({ inCallout: true, showInspect: false }),
                detachedQueuedHint ? h('div', { className: 'lmcp-sync-queued-note' }, detachedQueuedHint) : null,
                (isUnknownDetached || (info.detached.phase === 'ready' && (!canRecoverHere || replyPreview)))
                  ? h('details', { className: 'lmcp-detached-more' },
                      h('summary', { className: 'lmcp-detached-more-summary' }, t('detachedMoreOptions')),
                      h('div', { className: 'lmcp-detached-more-body' },
                        h('div', { className: 'lmcp-sync-callout-desc' }, t('detachedUnknownManualHint')),
                        h('div', { className: 'lmcp-diverge-actions' },
                          h('button', {
                            className: `lmcp-btn${armedRetry ? ' warn-confirm' : ''}`,
                            type: 'button',
                            disabled: syncDisabled,
                            onClick: () => ctrl.armOrRunConfirm(confirmKey('retry_delivery'), () => handleSyncAction('retry_delivery')),
                          }, armedRetry ? t('syncBtnRetryDeliveryConfirm') : t('syncBtnRetryDelivery')),
                          cancelBtnUnknown('retry_delivery'),
                          rebindFreshUnknown()
                        )
                      )
                    )
                  : null,
                renderReplyPreview()
              );
            }
            if (!st || st === 'in_sync' || st === 'unknown') return null;
            if (info.isSyncBusy) {
              const busyHint = hasRetryQueue ? getQueuedHintText() : '';
              return (safeSyncDetail || busyHint)
                ? h('div', { className: 'lmcp-sync-callout info', role: 'status', 'aria-live': 'polite' },
                    h('div', { className: 'lmcp-sync-callout-head' },
                      h('span', { className: 'lmcp-dot pulse', 'aria-hidden': true }),
                      h('span', { className: 'lmcp-sync-callout-title' }, t(info.syncMeta.labelKey))
                    ),
                    safeSyncDetail ? h('div', { className: 'lmcp-sync-callout-detail' }, safeSyncDetail) : null,
                    busyHint ? h('div', { className: 'lmcp-sync-queued-note' }, busyHint) : null
                  )
                : null;
            }

            const openWebBtn = (labelKey = 'syncActionOpenWeb', isPrimary = false) => (
              info.isBoundHere && currentSessionId
                ? h('button', {
                    className: `lmcp-btn${isPrimary ? ' primary' : ''}`,
                    type: 'button',
                    disabled: ctrl.busy,
                    onClick: () => ctrl.runAction((f) => f.focusCdpTab({ sessionId: currentSessionId })),
                  }, t(labelKey))
                : null
            );
            const openBrowserBtn = (labelKey = 'syncActionOpenBrowser', isPrimary = false) => (
              h('button', {
                className: `lmcp-btn${isPrimary ? ' primary' : ''}`,
                type: 'button',
                disabled: ctrl.busy,
                onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
              }, t(labelKey))
            );
            const queuedHintText = getQueuedHintText();
            const queuedHintNode = queuedHintText
              ? h('div', { className: 'lmcp-sync-queued-note' }, queuedHintText)
              : null;
            const recheckBtn = (isPrimary = false, label = 'syncActionRecheck') => (
              info.isBoundHere && currentSessionId
                ? h('button', {
                    className: `lmcp-btn${isPrimary ? ' primary' : ''}`,
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: () => handleSyncAction('pull'),
                  }, t(label))
                : null
            );
            const cancelBtn = (kind) => (
              isConfirmArmed(kind)
                ? h('button', {
                    className: 'lmcp-btn ghost',
                    type: 'button',
                    disabled: ctrl.busy,
                    onClick: () => ctrl.cancelConfirm(),
                  }, t('cancel'))
                : null
            );
            const rebindFreshBtn = () => {
              if (hasRetryQueue) return null;
              const armed = isConfirmArmed('rebind_fresh');
              return h(React.Fragment, null,
                h('button', {
                  className: `lmcp-btn ${armed ? 'danger-confirm' : 'ghost'}`,
                  type: 'button',
                  disabled: syncDisabled,
                  onClick: () => ctrl.armOrRunConfirm(confirmKey('rebind_fresh'), () => handleSyncAction('rebind_fresh')),
                }, armed ? t('syncBtnRebindFreshConfirm') : t('syncBtnRebindFresh')),
                cancelBtn('rebind_fresh')
              );
            };

            if (st === 'diverged') {
              const armedMerge = isConfirmArmed('merge');
              const desc = info.divergenceInfo
                ? t('syncDescDivergedCounts', {
                    dsh: info.divergenceInfo.dshAheadCount || 0,
                    web: info.divergenceInfo.webAheadCount || 0,
                  })
                : t('syncDescDiverged');
              return h('div', { className: 'lmcp-sync-callout warn', role: 'alert' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot warn', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t('syncLabelDiverged'))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, desc),
                safeSyncDetail ? h('div', { className: 'lmcp-sync-callout-detail' }, safeSyncDetail) : null,
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  h('button', {
                    className: `lmcp-btn ${armedMerge ? 'accent-confirm' : 'primary'}`,
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: () => ctrl.armOrRunConfirm(confirmKey('merge'), () => handleSyncAction('merge')),
                  }, armedMerge ? t('syncBtnMergeConfirm') : t('syncBtnMerge')),
                  cancelBtn('merge'),
                  openWebBtn('syncActionOpenWeb', false),
                  rebindFreshBtn()
                )
              );
            }

            if (st === 'history_edited') {
              const hasCount = info.revisionCount > 0;
              return h('div', { className: 'lmcp-sync-callout warn', role: 'alert' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot warn', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t(hasCount ? 'syncCalloutHistoryEditedCount' : 'syncCalloutHistoryEdited', { count: info.revisionCount }))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, t(hasCount ? 'syncDescHistoryEditedCount' : 'syncDescHistoryEdited', { count: info.revisionCount })),
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  h('button', {
                    className: 'lmcp-btn primary',
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: () => handleSyncAction('accept_revision'),
                  }, t(info.queuedInput && !hasRetryQueue && info.isBoundHere ? 'syncBtnAcceptRevisionSend' : 'syncBtnAcceptRevision')),
                  openWebBtn('syncActionCompareWeb', false)
                )
              );
            }

            if (st === 'delivery_unknown' || st === 'interrupted') {
              const armedRetry = isConfirmArmed('retry_delivery');
              const interrupted = st === 'interrupted';
              const calloutDesc = canRecoverHere
                ? t('syncDescRecoverable')
                : (isFirstDeliveryUnknown
                  ? t('syncDescFirstDeliveryUnknown')
                  : t(interrupted ? 'syncDescInterrupted' : 'syncDescDeliveryUnknown'));
              return h('div', { className: 'lmcp-sync-callout warn', role: 'alert' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot warn', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t(isFirstDeliveryUnknown ? 'firstDeliveryUnconfirmedTitle' : (interrupted ? 'syncLabelInterrupted' : 'syncLabelDeliveryUnknown')))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, calloutDesc),
                safeSyncDetail ? h('div', { className: 'lmcp-sync-callout-detail' }, safeSyncDetail) : null,
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  canRecoverHere
                    ? h('button', {
                        className: 'lmcp-btn primary',
                        type: 'button',
                        disabled: syncDisabled,
                        onClick: () => handleSyncAction('recover_reply'),
                      }, t('syncActionRecoverReply'))
                    : null,
                  interrupted && info.isBoundHere ? recheckBtn(!canRecoverHere) : null,
                  info.isBoundHere
                    ? openWebBtn(interrupted ? 'syncActionOpenWeb' : 'syncActionOpenWebCheck', !canRecoverHere && !interrupted)
                    : openBrowserBtn('syncActionOpenBrowser', !canRecoverHere),
                  h('button', {
                    className: `lmcp-btn${armedRetry ? ' warn-confirm' : ''}`,
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: () => ctrl.armOrRunConfirm(confirmKey('retry_delivery'), () => handleSyncAction('retry_delivery')),
                  }, armedRetry ? t('syncBtnRetryDeliveryConfirm') : t('syncBtnRetryDelivery')),
                  cancelBtn('retry_delivery'),
                  rebindFreshBtn()
                ),
                renderReplyPreview()
              );
            }

            if (webRecheck) {
              const description = st === 'delivery_unmatched' ? 'syncDescDeliveryUnmatched'
                : st === 'web_busy' ? 'syncDescWebBusy' : 'syncDescIncomplete';
              return h('div', { className: 'lmcp-sync-callout warn', role: 'alert' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot warn', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t(info.syncMeta.labelKey))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, t(description)),
                hasRetryQueue
                  ? queuedHintNode
                  : (info.queuedInput ? h('div', { className: 'lmcp-sync-queued-note' }, t('syncQueueCheckHint')) : null),
                h('div', { className: 'lmcp-diverge-actions' },
                  st === 'delivery_unmatched' ? openWebBtn('syncActionOpenWebCheck', true) : null,
                  recheckBtn(st !== 'delivery_unmatched', info.queuedInput && !hasRetryQueue ? 'syncQueueResume' : 'syncActionRecheck'),
                  st !== 'delivery_unmatched' ? openWebBtn() : null
                )
              );
            }

            if (st === 'tab_unresponsive' || st === 'model_unverified') {
              const checkModel = st === 'model_unverified';
              return h('div', { className: 'lmcp-sync-callout warn', role: 'alert', 'data-sync-status': st },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot warn', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t(info.syncMeta.labelKey))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, t(checkModel ? 'syncDescModelUnverified' : 'syncDescTabUnresponsive')),
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  info.isBoundHere
                    ? openWebBtn('openChat', true)
                    : openBrowserBtn('syncActionOpenBrowser', true),
                  recheckBtn(),
                  checkModel ? h('button', {
                    className: 'lmcp-btn',
                    type: 'button',
                    disabled: ctrl.busy || info.browserBusy,
                    onClick: handleRefreshModels,
                  }, t('refreshModels')) : null
                )
              );
            }

            if (st === 'unavailable') {
              return h('div', { className: 'lmcp-sync-callout err', role: 'alert' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot err', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t('syncLabelUnavailable'))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, t('syncDescUnavailable')),
                safeSyncDetail ? h('div', { className: 'lmcp-sync-callout-detail' }, safeSyncDetail) : null,
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  recheckBtn(info.browserConnected),
                  !info.browserConnected || info.browserNeedsLogin
                    ? h('button', {
                        className: 'lmcp-btn primary',
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                      }, info.browserNeedsLogin ? t('chipLoginLong') : t('launchBrowser'))
                    : openWebBtn('syncActionOpenWeb', false)
                )
              );
            }

            if (st === 'web_ahead' && info.isBoundHere) {
              const webAheadCount = info.divergenceInfo && Number(info.divergenceInfo.webAheadCount) > 0
                ? Number(info.divergenceInfo.webAheadCount)
                : 0;
              return h('div', { className: 'lmcp-sync-callout info', role: 'status' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot accent', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t('syncLabelWebAhead'))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' },
                  webAheadCount > 0 ? t('syncDescWebAheadCount', { count: webAheadCount }) : t('syncDescWebAhead')
                ),
                safeSyncDetail ? h('div', { className: 'lmcp-sync-callout-detail' }, safeSyncDetail) : null,
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  h('button', {
                    className: 'lmcp-btn primary',
                    type: 'button',
                    disabled: syncDisabled,
                    onClick: () => handleSyncAction('pull'),
                  }, t(info.queuedInput && !hasRetryQueue ? 'syncQueueResume' : 'syncActionPull')),
                  openWebBtn('syncActionOpenWeb', false)
                )
              );
            }

            if (st === 'dsh_ahead' && info.isBoundHere) {
              return h('div', { className: 'lmcp-sync-callout idle', role: 'status' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot accent', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t('syncLabelDshAhead'))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, safeSyncDetail || t('syncDescDshAhead'))
              );
            }

            if (st === 'draft') {
              return h('div', { className: 'lmcp-sync-callout warn', role: 'alert' },
                h('div', { className: 'lmcp-sync-callout-head' },
                  h('span', { className: 'lmcp-dot warn', 'aria-hidden': true }),
                  h('span', { className: 'lmcp-sync-callout-title' }, t('syncLabelDraft'))
                ),
                h('div', { className: 'lmcp-sync-callout-desc' }, t('syncDescDraft')),
                safeSyncDetail ? h('div', { className: 'lmcp-sync-callout-detail' }, safeSyncDetail) : null,
                queuedHintNode,
                h('div', { className: 'lmcp-diverge-actions' },
                  info.isBoundHere
                    ? openWebBtn('syncActionOpenWeb', true)
                    : openBrowserBtn('syncActionOpenBrowser', true),
                  recheckBtn(false)
                )
              );
            }

            return null;
          };

          // Blank new session: clean 1-line onboarding ONLY if Gemini model selected & disconnected/needs_login.
          const handleRefreshModels = () => ctrl.runAction((f) => f.refreshCdpModels(currentSessionId ? { sessionId: currentSessionId } : {}));
          const renderModelCheckNotice = (standalone = false) => {
            if (!modelCheckFeedback) return null;
            const dotCls = modelCheckFeedback.tone === 'err' ? 'err' : (modelCheckFeedback.tone === 'warn' ? 'warn' : 'accent');
            const refreshBtn = modelCheckFeedback.canRefresh
              ? h('button', {
                  className: 'lmcp-btn ghost',
                  type: 'button',
                  disabled: ctrl.busy || info.browserBusy,
                  onClick: handleRefreshModels,
                }, t('refreshModels'))
              : null;
            const openChatBtn = modelCheckFeedback.canOpenChat && info.isBoundHere && currentSessionId
              ? h('button', {
                  className: 'lmcp-btn ghost',
                  type: 'button',
                  disabled: ctrl.busy,
                  onClick: () => ctrl.runAction((f) => f.focusCdpTab({ sessionId: currentSessionId })),
                }, t('openChat'))
              : null;
            const noticeActions = (refreshBtn || openChatBtn)
              ? h('div', { className: 'lmcp-dock-right' }, openChatBtn, refreshBtn)
              : null;
            if (standalone) {
              const stripCls = modelCheckFeedback.tone === 'err' ? 'err-strip' : (modelCheckFeedback.tone === 'warn' ? 'warn-strip' : 'info-strip');
              return h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', {
                  className: `lmcp-dock-card ${stripCls}`,
                  role: modelCheckFeedback.isAlert ? 'alert' : 'status',
                  'data-model-check-status': modelCheckFeedback.status,
                },
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: `lmcp-dot ${dotCls}` }),
                      h('span', { className: 'lmcp-meta', title: modelCheckFeedback.text }, modelCheckFeedback.text)
                    ),
                    noticeActions
                  ),
                  isBlank ? renderNoticeBar(ctrl) : null
                )
              );
            }
            const nestedCls = modelCheckFeedback.tone === 'err' ? ' err' : (modelCheckFeedback.tone === 'warn' ? ' warn' : '');
            return h('div', {
              className: `lmcp-dock-inline-strip lmcp-collapsed-notice${nestedCls}`,
              role: modelCheckFeedback.isAlert ? 'alert' : 'status',
              'data-model-check-status': modelCheckFeedback.status,
            },
              h('div', { className: 'lmcp-dock-left' },
                h('span', { className: `lmcp-dot ${dotCls}` }),
                h('span', { className: 'lmcp-meta', title: modelCheckFeedback.text }, modelCheckFeedback.text)
              ),
              noticeActions
            );
          };

          if (isBlank && !info.responseWait && !info.detached && !canRecoverHere && !info.isSyncAttention && !hasRetryQueue) {
            if (!isGeminiModel || !state) {
              return withActivityModal(renderModelCheckNotice(true));
            }
            const showBlankConnectorGuide = info.connectorStatus === 'failed' || (info.connectorStatus === 'unknown' && !info.hasAnyBinding);
            if (!info.browserConnected || info.browserNeedsLogin) {
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: `lmcp-dock-card${info.browserNeedsLogin ? ' warn-strip' : ''}` },
                  renderProgressBar(ctrl.busy),
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: `lmcp-dot ${info.browserNeedsLogin ? 'warn' : ''}` }),
                      h('span', { className: 'lmcp-meta' }, t('blankOnboarding', { name: info.mentionName }))
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      navAvailable && showBlankConnectorGuide
                        ? h('button', {
                            className: 'lmcp-btn ghost',
                            type: 'button',
                            onClick: () => openPluginSettingsPage(),
                          }, t('connectorOpenSetup'))
                        : null,
                      h('button', {
                        className: info.browserNeedsLogin ? 'lmcp-status-chip warn' : 'lmcp-btn primary',
                        type: 'button',
                        disabled: ctrl.busy,
                        onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                      }, info.browserNeedsLogin ? t('chipLoginLong') : t('launchBrowser'))
                    )
                  ),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (showBlankConnectorGuide) {
              const isFailed = info.connectorStatus === 'failed';
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', {
                  className: `lmcp-dock-card ${isFailed ? 'err-strip' : 'info-strip'}`,
                  role: isFailed ? 'alert' : 'status',
                  'data-connector-guide': info.connectorStatus,
                },
                  renderProgressBar(ctrl.busy),
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: `lmcp-dot ${isFailed ? 'err' : 'warn'}` }),
                      h('span', { className: 'lmcp-meta' }, t(isFailed ? 'connectorGuideFailed' : 'connectorGuideUnknown', { name: info.mentionName }))
                    ),
                    navAvailable
                      ? h('div', { className: 'lmcp-dock-right' },
                          h('button', {
                            className: 'lmcp-btn',
                            type: 'button',
                            onClick: () => openPluginSettingsPage(),
                          }, t('connectorOpenSetup'))
                        )
                      : null
                  ),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            return withActivityModal(renderModelCheckNotice(true));
          }

          // Active session collapsed: show slim sync attention/web_ahead strip or pending-image strip when relevant.
          if (!dockOpen) {
            const renderCollapsedRetryNotice = () => {
              if (!hasRetryQueue) return null;
              const isMulti = info.retryQueueCount > 1;
              const txt = isMulti
                ? t('syncRetryQueueMultiCompact', { count: info.retryQueueCount })
                : t('syncRetryQueueSingleCompact');
              return h('div', {
                className: `lmcp-dock-inline-strip lmcp-collapsed-notice${isMulti ? ' warn' : ''}`,
                role: isMulti ? 'alert' : 'status',
                'data-retry-queue-count': String(info.retryQueueCount),
              },
                h('div', { className: 'lmcp-dock-left' },
                  h('span', { className: `lmcp-dot ${isMulti ? 'warn' : 'accent'}` }),
                  h('span', { className: 'lmcp-meta', title: txt }, txt)
                )
              );
            };
            if (info.responseWait) {
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: 'lmcp-dock-card info-strip' },
                  renderProgressBar(true),
                  h(ResponseWaitStrip, {
                    wait: info.responseWait,
                    t,
                    busy: ctrl.busy,
                    onStop: handleStopWaiting,
                  }),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (info.detached && info.syncStatus !== 'unavailable') {
              const dv = getDetachedPhaseVisual(info.detached);
              const isActiveDetached = info.detached.phase === 'working' || info.detached.phase === 'checking';
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: `lmcp-dock-card ${dv.stripCls}` },
                  renderProgressBar(ctrl.busy || isActiveDetached),
                  renderDetachedRow({
                    inCallout: false,
                    showInspect: info.detached.phase === 'unknown',
                  }),
                  renderCollapsedRetryNotice(),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (info.isSyncAttention) {
              const isErr = info.syncStatus === 'unavailable';
              const isTabUnresponsive = info.syncStatus === 'tab_unresponsive';
              const isModelUnverified = info.syncStatus === 'model_unverified';
              let alertText = t('divergeAlertCompact');
              let btnLabel = t('divergeActionBtn');
              if (info.syncStatus === 'unavailable') {
                alertText = t('syncAlertUnavailable');
                btnLabel = t('syncActionInspect');
              } else if (isTabUnresponsive) {
                alertText = t('syncAlertTabUnresponsive');
                btnLabel = t('syncActionInspect');
              } else if (isModelUnverified) {
                alertText = t('syncAlertModelUnverified');
                btnLabel = t('syncActionInspect');
              } else if (info.syncStatus === 'delivery_unknown') {
                alertText = canRecoverHere
                  ? t('syncAlertRecoverable')
                  : (isFirstDeliveryUnknown
                    ? t('syncAlertFirstDeliveryUnknown')
                    : t('syncAlertDeliveryUnknown'));
                btnLabel = t('syncActionInspect');
              } else if (info.syncStatus === 'history_edited') {
                alertText = info.revisionCount > 0
                  ? t('syncAlertHistoryEditedCount', { count: info.revisionCount })
                  : t('syncAlertHistoryEdited');
                btnLabel = t('syncActionReview');
              } else if (webRecheck) {
                alertText = t(info.syncStatus === 'delivery_unmatched' ? 'syncAlertDeliveryUnmatched'
                  : info.syncStatus === 'web_busy' ? 'syncAlertWebBusy' : 'syncAlertIncomplete');
                btnLabel = t('syncActionInspect');
              } else if (info.syncStatus === 'interrupted') {
                alertText = canRecoverHere ? t('syncAlertRecoverable') : t('syncAlertInterrupted');
                btnLabel = t('syncActionInspect');
              } else if (info.syncStatus === 'draft') {
                alertText = t('syncAlertDraft');
                btnLabel = t('syncActionResolve');
              }
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: `lmcp-dock-card ${isErr ? 'err-strip' : 'warn-strip'}`, role: 'alert' },
                  renderProgressBar(ctrl.busy),
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: `lmcp-dot ${isErr ? 'err' : 'warn'}` }),
                      h('span', { className: 'lmcp-meta', title: safeSyncDetail || alertText }, alertText)
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      isTabUnresponsive || isModelUnverified
                        ? h(React.Fragment, null,
                            info.isBoundHere && currentSessionId
                              ? h('button', {
                                  className: 'lmcp-btn primary',
                                  type: 'button',
                                  disabled: ctrl.busy,
                                  onClick: () => ctrl.runAction((f) => f.focusCdpTab({ sessionId: currentSessionId })),
                                }, t('openChat'))
                              : h('button', {
                                  className: 'lmcp-btn primary',
                                  type: 'button',
                                  disabled: ctrl.busy,
                                  onClick: () => ctrl.runAction((f) => f.launchCdpBrowser()),
                                }, t('syncActionOpenBrowser')),
                            info.isBoundHere && currentSessionId
                              ? h('button', {
                                  className: 'lmcp-btn',
                                  type: 'button',
                                  disabled: syncDisabled,
                                  onClick: () => handleSyncAction('pull'),
                                }, t('syncActionRecheck'))
                              : null
                          )
                        : null,
                      canRecoverHere && (info.syncStatus === 'delivery_unknown' || info.syncStatus === 'interrupted')
                        ? h('button', {
                            className: 'lmcp-btn primary',
                            type: 'button',
                            disabled: syncDisabled,
                            onClick: () => handleSyncAction('recover_reply'),
                          }, t('syncActionRecoverReply'))
                        : null,
                      h('button', {
                        className: isTabUnresponsive || isModelUnverified || (canRecoverHere && (info.syncStatus === 'delivery_unknown' || info.syncStatus === 'interrupted')) ? 'lmcp-btn ghost' : 'lmcp-btn',
                        type: 'button',
                        onClick: () => setDockOpenForSession(true, { expand: true, tab: 'chat' }),
                      }, btnLabel)
                    )
                  ),
                  renderCollapsedRetryNotice(),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (waitingForRetryQueue) {
              const isMulti = info.retryQueueCount > 1;
              const queueText = isMulti
                ? t('syncRetryQueueMultiCompact', { count: info.retryQueueCount })
                : t(!isGeminiModel ? 'syncRetryQueueSwitch' : canResumeSingleRetry ? 'syncRetryQueueSingleCompact' : 'syncRetryQueueSingleNoTokenHint');
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', {
                  className: `lmcp-dock-card ${isMulti ? 'warn-strip' : 'info-strip'}`,
                  role: isMulti ? 'alert' : 'status',
                  'data-retry-queue-count': String(info.retryQueueCount),
                },
                  renderProgressBar(ctrl.busy || info.isSyncBusy),
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: `lmcp-dot ${isMulti ? 'warn' : 'accent'}` }),
                      h('span', { className: 'lmcp-meta', title: queueText }, queueText)
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      canResumeSingleRetry
                        ? h('button', {
                            className: 'lmcp-btn primary',
                            type: 'button',
                            disabled: syncDisabled,
                            onClick: handleResumeInput,
                          }, t('syncRetryQueueResumeOne'))
                        : null,
                      !canResumeSingleRetry && info.isBoundHere && currentSessionId
                        ? h('button', {
                            className: 'lmcp-btn',
                            type: 'button',
                            disabled: syncDisabled,
                            onClick: () => handleSyncAction('pull'),
                          }, t('syncActionRecheck'))
                        : null,
                      h('button', {
                        className: 'lmcp-btn ghost',
                        type: 'button',
                        onClick: () => setDockOpenForSession(true, { expand: true, tab: 'chat' }),
                      }, t('syncActionInspect'))
                    )
                  ),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (waitingForCheck || (info.syncStatus === 'web_ahead' && info.isBoundHere)) {
              const webAheadCount = info.divergenceInfo && Number(info.divergenceInfo.webAheadCount) > 0
                ? Number(info.divergenceInfo.webAheadCount)
                : 0;
              const aheadText = waitingForCheck ? t('syncQueueReady') : webAheadCount > 0
                ? t('syncAlertWebAheadCount', { count: webAheadCount })
                : t('syncAlertWebAhead');
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: 'lmcp-dock-card info-strip', role: 'status' },
                  renderProgressBar(ctrl.busy || info.isSyncBusy),
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: 'lmcp-dot accent' }),
                      h('span', { className: 'lmcp-meta', title: safeSyncDetail || aheadText }, aheadText)
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      h('button', {
                        className: 'lmcp-btn primary',
                        type: 'button',
                        disabled: syncDisabled,
                        onClick: () => handleSyncAction('pull'),
                      }, t(info.queuedInput && !hasRetryQueue ? 'syncQueueResume' : 'syncActionPull')),
                      h('button', {
                        className: 'lmcp-btn ghost',
                        type: 'button',
                        onClick: () => setDockOpenForSession(true, { expand: true, tab: 'chat' }),
                      }, t('syncActionInspect'))
                    )
                  ),
                  renderCollapsedRetryNotice(),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (info.pendingImageCount > 0) {
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: 'lmcp-dock-card' },
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: 'lmcp-dot accent' }),
                      h('span', { className: 'lmcp-meta' }, t('pendingImages', { count: info.pendingImageCount }))
                    )
                  ),
                  renderDockNoticeStrip(),
                  renderModelCheckNotice(false)
                )
              ));
            }
            if (ctrl.notice) {
              const isNoticeErr = ctrl.noticeTone === 'err';
              const isNoticeWarn = ctrl.noticeTone === 'warn';
              const stripCls = isNoticeErr ? 'err-strip' : (isNoticeWarn ? 'warn-strip' : 'info-strip');
              const dotToneCls = isNoticeErr ? 'err' : (isNoticeWarn ? 'warn' : 'accent');
              return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
                h('div', { className: `lmcp-dock-card ${stripCls}`, role: isNoticeErr ? 'alert' : 'status' },
                  h('div', { className: 'lmcp-dock-inline-strip' },
                    h('div', { className: 'lmcp-dock-left' },
                      h('span', { className: `lmcp-dot ${dotToneCls}` }),
                      h('span', { className: 'lmcp-meta', title: ctrl.notice }, ctrl.notice)
                    ),
                    h('div', { className: 'lmcp-dock-right' },
                      h('button', {
                        className: 'lmcp-btn ghost',
                        type: 'button',
                        onClick: () => setDockOpenForSession(true, { expand: true, tab: 'chat' }),
                      }, t('syncActionInspect')),
                      isNoticeErr
                        ? h('button', {
                            className: 'lmcp-notice-dismiss',
                            type: 'button',
                            'aria-label': t('dismissNotice'),
                            onClick: ctrl.dismissNotice,
                          }, '×')
                        : null
                    )
                  ),
                  renderModelCheckNotice(false)
                )
              ));
            }
            return withActivityModal(renderModelCheckNotice(true));
          }

          let dotCls = 'lmcp-dot';
          let statusLabel = t('checkingStatus');
          if (state) {
            if (!state.listening) {
              dotCls = 'lmcp-dot err';
              statusLabel = t('mcpListenFailed', { port: state.port });
            } else if (info.syncStatus === 'unavailable') {
              dotCls = 'lmcp-dot err';
              statusLabel = t('headerSyncUnavailable');
            } else if (info.detached) {
              const dv = getDetachedPhaseVisual(info.detached);
              dotCls = dv.dotCls;
              statusLabel = t(dv.headerKey);
            } else if (info.isSyncAttention) {
              dotCls = 'lmcp-dot warn';
              statusLabel = t((info.syncMeta && info.syncMeta.headerKey) || 'browserDiverged');
            } else if (info.isSyncBusy) {
              dotCls = 'lmcp-dot pulse';
              statusLabel = t((info.syncMeta && info.syncMeta.labelKey) || 'browserBusyBound');
            } else if (info.browserBusyHere) {
              dotCls = 'lmcp-dot pulse';
              statusLabel = info.isBoundHere ? t('browserBusyBound') : t('browserBusy');
            } else if (info.browserNeedsLogin) {
              dotCls = 'lmcp-dot warn';
              statusLabel = t('browserNeedsLogin');
            } else if (hasRetryQueue) {
              dotCls = 'lmcp-dot warn';
              statusLabel = t(info.retryQueueCount > 1 ? 'syncRetryQueueMultiTitle' : 'syncRetryQueueSingleTitle', { count: info.retryQueueCount });
            } else if (info.browserConnected && info.isBoundHere) {
              dotCls = info.syncStatus === 'web_ahead' ? 'lmcp-dot accent' : 'lmcp-dot ok';
              const boundTitle = (info.myBinding && info.myBinding.title)
                ? info.myBinding.title.replace(/\s*-\s*Google Gemini$/i, '')
                : t('browserBoundDefault');
              statusLabel = isGeminiModel ? boundTitle : t('dockBoundNativeStatus', { title: boundTitle });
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

          const tabId = (name) => `lmcp-tab-${currentSessionId || 's'}-${name}`;
          const panelId = (name) => `lmcp-tabpanel-${currentSessionId || 's'}-${name}`;
          const chatTabLabel = info.isDivergedHere
            ? t('tabChatDiverged')
            : (info.isSyncAttention
              ? t('tabChatAttention')
              : (info.syncStatus === 'web_ahead' && info.isBoundHere ? t('tabChatAhead') : t('tabChat')));
          const syncedAtLabel = info.isBoundHere && info.myBinding && info.myBinding.lastSyncedAt
            ? formatLastActive(info.myBinding.lastSyncedAt, t)
            : '';
          const armedUnbind = isConfirmArmed('unbind_session');

          return withActivityModal(h('section', { className: 'lmcp-dock-wrap', 'aria-label': t('dockRegionAria') },
            h('div', { className: 'lmcp-dock-card' },
              renderProgressBar(ctrl.busy || info.isSyncBusy),
              h('div', { className: 'lmcp-dock-bar' },
                h('button', {
                  className: 'lmcp-dock-toggle-btn',
                  type: 'button',
                  'aria-expanded': expanded ? 'true' : 'false',
                  onClick: () => setExpanded((v) => !v),
                },
                  h('span', { className: dotCls }),
                  h('span', { className: 'lmcp-title' }, t('shortTitle')),
                  h('span', { className: 'lmcp-meta' }, statusLabel)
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
              info.responseWait
                ? h(ResponseWaitStrip, {
                    wait: info.responseWait,
                    t,
                    busy: ctrl.busy,
                    onStop: handleStopWaiting,
                    className: 'lmcp-wait-strip',
                  })
                : (info.detached && info.syncStatus !== 'unavailable' && (!expanded || safeActiveTab !== 'chat')
                    ? renderDetachedRow({ inCallout: false, showInspect: info.detached.phase === 'unknown' })
                    : null),
              renderDockNoticeStrip(),
              renderModelCheckNotice(false),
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
                        }, chatTabLabel),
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
                              h('div', { className: 'lmcp-chat-title-row' },
                                h('div', { className: 'lmcp-chat-title', title: info.isBoundHere ? info.myBinding.chatUrl : '' },
                                  info.isBoundHere
                                    ? (info.myBinding.title ? info.myBinding.title.replace(/\s*-\s*Google Gemini$/i, '') : t('browserBoundDefault'))
                                    : (isFirstDeliveryAttention ? t('firstDeliveryUnconfirmedTitle') : t('notBoundTitle'))
                                ),
                                renderSyncPill()
                              ),
                              h('div', { className: 'lmcp-meta' },
                                info.isBoundHere
                                  ? [
                                      t('webModelsCount', { count: info.modelCount, turns: info.myBinding.webTurnCount || 0 }),
                                      syncedAtLabel ? t('lastSyncedLabel', { time: syncedAtLabel }) : null,
                                    ].filter(Boolean).join(' · ')
                                  : (isFirstDeliveryAttention ? t('firstDeliveryUnconfirmedDesc') : t('notBoundDesc', { count: info.modelCount }))
                              ),
                              info.isBoundHere && !isGeminiModel
                                ? h('div', { className: 'lmcp-bound-native-hint' }, t('boundNativeHint'))
                                : null
                            ),
                            h('div', { className: 'lmcp-chat-actions' },
                              currentSessionId && info.isBoundHere && info.syncStatus !== 'history_edited' && !webRecheck
                                && !waitingForCheck && !waitingForRetryQueue && !(info.queuedInput && !hasRetryQueue && info.syncStatus === 'web_ahead')
                                && info.syncStatus !== 'tab_unresponsive' && info.syncStatus !== 'model_unverified'
                                ? h('button', {
                                    className: 'lmcp-btn',
                                    type: 'button',
                                    disabled: syncDisabled,
                                    title: t('syncWebTip'),
                                    onClick: () => handleSyncAction('pull'),
                                  }, t('syncWeb'))
                                : null,
                              h('button', {
                                className: 'lmcp-btn',
                                type: 'button',
                                disabled: ctrl.busy || info.browserBusy,
                                onClick: handleRefreshModels,
                              }, t('refreshModels')),
                              currentSessionId && info.isBoundHere
                                ? h(React.Fragment, null,
                                    h('button', {
                                      className: `lmcp-btn ${armedUnbind ? 'danger-confirm' : 'ghost'}`,
                                      type: 'button',
                                      disabled: syncDisabled || hasRetryQueue,
                                      title: t(hasRetryQueue ? 'syncRetryQueueUnbind' : 'newWebChatTip'),
                                      onClick: () => ctrl.armOrRunConfirm(
                                        confirmKey('unbind_session'),
                                        () => ctrl.runAction((f) => f.unbindCdpSession({ sessionId: currentSessionId }))
                                      ),
                                    }, armedUnbind ? t('newWebChatConfirm') : t('newWebChat')),
                                    armedUnbind
                                      ? h('button', {
                                          className: 'lmcp-btn ghost',
                                          type: 'button',
                                          disabled: ctrl.busy,
                                          onClick: () => ctrl.cancelConfirm(),
                                        }, t('cancel'))
                                      : null
                                  )
                                : null
                            )
                          ),
                          info.connectorStatus === 'failed' || (!info.isBoundHere && info.connectorStatus === 'unknown' && !info.hasAnyBinding)
                            ? h(ConnectorGuidanceStrip, {
                                status: info.connectorStatus,
                                mentionName: info.mentionName,
                                t,
                                canOpenSettings: navAvailable,
                                onOpenSettings: openPluginSettingsPage,
                              })
                            : null,
                          h(ModelSelectionSummary, {
                            selectedModel,
                            isGeminiModel,
                            models: info.myBinding?.webModel ? [info.myBinding.webModel]
                              : info.myBinding && !Object.hasOwn(info.myBinding, 'webModel') ? info.models : [],
                            modelCheck,
                            t,
                          }),
                          info.failedFollowup
                            ? h(FailedFollowupCallout, {
                                followup: info.failedFollowup,
                                blockedByUnverified: info.failedFollowup.blocked || info.syncStatus === 'delivery_unknown' || info.syncStatus === 'interrupted',
                                disabled: syncDisabled,
                                t,
                                onFollowupAction: handleFollowupAction,
                                confirmKey,
                                isConfirmArmed,
                                armOrRunConfirm: ctrl.armOrRunConfirm,
                                cancelConfirm: ctrl.cancelConfirm,
                              })
                            : null,
                          renderSyncCallout(),
                          replyPreview && !info.detached && info.syncStatus !== 'delivery_unknown' && info.syncStatus !== 'interrupted'
                            ? h('div', { className: 'lmcp-sync-callout warn', role: 'status' }, renderReplyPreview())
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
          ));
        }

        function BridgeDockWidget(props) {
          return h(PortalContext.Provider, { value: props && props.useDocumentPortal },
            h(BridgeDockWidgetInner, props)
          );
        }

        function renderModelChips(models, t) {
          if (!Array.isArray(models) || models.length === 0) return null;
          return h('div', { className: 'lmcp-model-chips' },
            models.map((m) => {
              const suffix = formatModelChipSuffix(m, t);
              return h('span', {
                key: m.label,
                className: `lmcp-model-chip${m.selected ? ' current' : ''}`,
                title: m.description || m.label,
              }, m.label, suffix);
            })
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
                    onClick: () => ctrl.runAction((f) => f.refreshCdpModels({})),
                  }, t('refreshModels'))
                )
              ),
              renderModelChips(info.models, t)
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
          const currentModel = findUniqueSelectedWebModel(info.models);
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
                    onClick: () => ctrl.runAction((f) => f.refreshCdpModels({})),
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
              renderModelChips(info.models, t),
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

        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
          name: 'conversation.chat.turnTail',
          id: 'localmcp-recovered-tools',
          order: 40,
          label: () => translate('recoveredToolsSlotLabel'),
        }, RecoveredToolsTurnTail));
      },
    };
  },
});
