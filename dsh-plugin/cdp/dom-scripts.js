// Browser-side Runtime.evaluate script builders for Gemini Web.
// Selectors, attachment recognition rules, and shared DOM preambles live in ./dom-selectors.js.

import {
  DOM_COMPARE_DOC_ORDER_PREAMBLE,
  DOM_DETECT_NEEDS_LOGIN_PREAMBLE,
  DOM_EXTRACT_ASSISTANT_CONTENT_PREAMBLE,
  DOM_EXTRACT_ATTACHMENTS_PREAMBLE,
  DOM_EXTRACT_BODY_PANELS_PREAMBLE,
  DOM_EXTRACT_CHAT_ID_PREAMBLE,
  DOM_EXTRACT_CLEAN_TEXT_PREAMBLE,
  DOM_EXTRACT_PLAIN_PREAMBLE,
  DOM_EXTRACT_THOUGHTS_PREAMBLE,
  DOM_EXTRACT_USER_TEXT_PREAMBLE,
  DOM_GET_RESP_ID_PREAMBLE,
  DOM_GET_USER_ID_PREAMBLE,
  DOM_HISTORY_EDIT_PREAMBLE,
  DOM_INSPECT_DRAFT_PREAMBLE,
  DOM_IS_BUSY_PREAMBLE,
  DOM_IS_INSIDE_EL_PREAMBLE,
  DOM_IS_NOISE_EL_PREAMBLE,
  DOM_IS_VISIBLE_PREAMBLE,
  DOM_NORM_FINGERPRINT_PREAMBLE,
  DOM_PARSE_MODEL_ITEM_PREAMBLE,
  DOM_SELECT_ROLE_NODES_PREAMBLE,
  DOM_THINKING_LEVEL_PREAMBLE,
  GEMINI_ASSISTANT_ATTACHMENT_SELECTORS,
  GEMINI_COMPOSER_ATTACHMENT_SELECTORS,
  GEMINI_CONVERSATION_CONTAINER_SELECTORS,
  GEMINI_EXCLUDED_COMPOSER_ANCESTORS,
  GEMINI_EXCLUDED_MENTION_ANCESTORS,
  GEMINI_GLOBAL_BUSY_SELECTORS,
  GEMINI_INPUT_SELECTORS,
  GEMINI_LAST_RESPONSE_BUSY_SELECTORS,
  GEMINI_MENTION_OPTION_SELECTORS,
  GEMINI_MODEL_OPTION_SELECTORS,
  GEMINI_MODEL_SWITCHER_SELECTORS,
  GEMINI_NOISE_ANCESTOR_SELECTOR,
  GEMINI_PAGE_ERROR_SELECTORS,
  GEMINI_RESPONSE_BODY_SELECTORS,
  GEMINI_RESPONSE_SELECTORS,
  GEMINI_SEND_SELECTORS,
  GEMINI_STOP_SELECTORS,
  GEMINI_THOUGHT_SELECTORS,
  GEMINI_USER_ATTACHMENT_SELECTORS,
  GEMINI_USER_SELECTORS,
  GEMINI_USER_TEXT_SELECTORS,
} from './dom-selectors.js';

// Both streaming receipts and subsequent history scans must hash the same text.
const ASSISTANT_ATTACHMENTS = `
    const assistantAttachmentSels = ${JSON.stringify(GEMINI_ASSISTANT_ATTACHMENT_SELECTORS)};
    const withAttachments = (node, body) => {
      const descriptions = extractAttachments(node, assistantAttachmentSels, { excludeThought: true });
      return [body, ...descriptions.filter(desc => !body.includes(desc))].join('\\n').trim();
    };`;

export {
  GEMINI_COMPOSER_ATTACHMENT_SELECTORS,
  GEMINI_CONVERSATION_CONTAINER_SELECTORS,
  GEMINI_GLOBAL_BUSY_SELECTORS,
  GEMINI_INPUT_SELECTORS,
  GEMINI_LAST_RESPONSE_BUSY_SELECTORS,
  GEMINI_MENTION_OPTION_SELECTORS,
  GEMINI_MODEL_OPTION_SELECTORS,
  GEMINI_MODEL_SWITCHER_SELECTORS,
  GEMINI_NOISE_ANCESTOR_SELECTOR,
  GEMINI_RESPONSE_BODY_SELECTORS,
  GEMINI_RESPONSE_SELECTORS,
  GEMINI_SEND_SELECTORS,
  GEMINI_STOP_SELECTORS,
  GEMINI_USER_ATTACHMENT_SELECTORS,
  GEMINI_USER_SELECTORS,
};

function normalizeExpectedChatId(expectedChatId) {
  if (expectedChatId === undefined) return { enforce: false, target: '' };
  if (expectedChatId === null) return { enforce: true, target: '' };
  return { enforce: true, target: String(expectedChatId).trim() };
}

const DOM_CHECK_TARGET_CHAT_PREAMBLE = `
    const isGeminiBlankAppUrlInPage = (urlStr) => {
      const raw = String(urlStr || '').trim();
      if (!raw) return false;
      try {
        const u = new URL(raw);
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'gemini.google.com') return false;
        return /^\\/(?:(?:u\\/\\d+\\/)?app)?\\/?$/.test(u.pathname);
      } catch (_) {
        return false;
      }
    };
    const matchesExpectedTarget = (href, chatId, enforceTarget, targetChatId) => {
      if (!enforceTarget) return true;
      if (targetChatId) return chatId === targetChatId;
      return isGeminiBlankAppUrlInPage(href) && chatId === null;
    };`;

const DOM_VERIFY_COMPOSER_TEXT_PREAMBLE = `
    const verifyExpectedComposerText = (draft, expectedNorm, { requireText, hasMention, mentionLower, mentionTool, beforeTyping }) => {
      if (draft.editing) return { ok: false, code: 'HISTORY_EDITING', error: '网页正在编辑历史提问，已暂停发送。' };
      if (hasMention ? (draft.chipCount !== 1 || !draft.chipVisible || !draft.chipTool || !mentionLower ||
        draft.chipLabel.toLowerCase() !== mentionLower || (mentionTool && draft.chipTool !== mentionTool)) : draft.chipCount !== 0) {
        return { ok: false, code: 'MENTION_MISMATCH', error: '输入框中的应用标签缺失或与所选连接器不一致，已停止发送。' };
      }
      if (beforeTyping && document.activeElement !== draft.inputEl) {
        return { ok: false, code: 'INPUT_NOT_FOCUSED', error: '输入焦点已离开 Gemini 输入框。' };
      }
      const actual = draft.normalizedText;
      // Quill inserts a single separator after a mention. All other whitespace
      // (including blank lines and indentation) belongs to the prompt.
      if (actual !== expectedNorm && !(hasMention && actual === ' ' + expectedNorm)) {
        return { ok: false, code: requireText ? 'INPUT_VERIFY_FAILED' : 'DRAFT_EXISTS', error: '输入框正文或排版与待发内容不一致，已停止发送。' };
      }
      if (!beforeTyping && !actual.trim() && !draft.hasAttachments) {
        return { ok: false, code: 'EMPTY_COMPOSER', error: 'Gemini composer is empty before submit.' };
      }
      return { ok: true };
    };`;

function normalizeExpectedTextForScript(text) {
  return String(text || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ');
}

function attachmentGuard({ allowUploadedAttachments, expectedAttachmentCount, attachmentToken } = {}) {
  const count = allowUploadedAttachments ? (expectedAttachmentCount ?? 1) : 0;
  return `
    const attachmentMismatch = draft => draft.attachmentCount !== ${JSON.stringify(count)}
      || draft.previews.some(el => ${JSON.stringify(attachmentToken || '')} && el[Symbol.for('localmcp:upload')] !== ${JSON.stringify(attachmentToken || '')});`;
}

function conversationGuard(baseline) {
  if (!Number.isInteger(baseline?.userQueryCount)) return '';
  return `
    ${DOM_GET_USER_ID_PREAMBLE}
    const users = selectRoleNodes(document, ${JSON.stringify(GEMINI_USER_SELECTORS)});
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    ${DOM_IS_BUSY_PREAMBLE}
    const latestResponse = selectRoleNodes(document, ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)}).at(-1);
    if (users.length !== ${baseline.userQueryCount} || getUserId(users.at(-1)) !== ${JSON.stringify(baseline.lastUserId || '')}
        || isPageBusy(latestResponse)) {
      return { ok: false, clicked: false, blocked: true, code: 'WEB_TURN_CHANGED', error: '网页提问或生成状态已变化，请重新同步。' };
    }`;
}

// Only accept a terminal notice from the response UI. A model quoting the
// notice in Markdown, a spinner or an unmounted body is not a completed turn.
const DOM_RESPONSE_STATUS = `
    const terminalStatus = (node) => {
      if (!node) return '';
      const notices = 'response-info-line .info-content, [data-test-id="response-stopped"], .response-stopped, .response-error, .error-message, [role="alert"]';
      for (const marker of node.querySelectorAll?.(notices) || []) {
        if (!isVisible(marker) || marker.closest?.('message-content, .markdown, model-thoughts, user-query')) continue;
        const label = String(marker.innerText || marker.textContent || '').replace(/\\s+/g, ' ').trim();
        if (/^(?:你已让系统停止这条回答|你已停止(?:生成|这条回答)|已停止生成|you stopped (?:this |the )?response|you stopped Gemini from responding|response stopped(?: by (?:the )?user)?|generation stopped)[.!。！]?$/i.test(label)) return 'stopped';
        if (/^(?:出了点问题|生成回答时出错|无法生成回答|something went wrong|couldn.t generate a response)(?:[.,，。!！ ]+(?:请(?:稍后)?重试|please try again(?: later)?)?)?[.。!！]?$/i.test(label)) return 'failed';
      }
      return '';
    };`;

// Shared read-only turn pairing and extraction helpers reused by both full
// history reads and lightweight watch_reply polling.
const DOM_CONVERSATION_TURNS_PREAMBLE = `
    const extractAssistantWithTerminal = (rNode) => {
      let assistantText = rNode
        ? extractAssistantContent(rNode, { skipEmptyInnerText: false }).text
        : '';
      const terminal = terminalStatus(rNode);
      if (terminal) {
        const note = terminal === 'stopped' ? '[用户已停止生成]' : '[Gemini 生成失败]';
        assistantText = assistantText ? assistantText + '\\n\\n' + note : note;
      }
      return { assistantText, terminal };
    };

    const extractPair = (uNode, rNode, idx, turnNode) => {
      const { text: userText, plain: userPlainText, attachmentCount: userAttachmentCount } = extractUserParts(uNode);
      const { assistantText, terminal } = extractAssistantWithTerminal(rNode);
      const userId = uNode ? getUserId(uNode) : '';
      const containerId = getRespId(turnNode) || getRespId(rNode) || userId || '';
      return { index: idx, containerId, userId, userText, userPlainText, userAttachmentCount, assistantText,
        ...(terminal ? { terminal } : {}) };
    };

    const pairNodesInDocOrder = (uList, rList, orderMap, scopeNode = null) => {
      const events = [];
      for (const node of uList) {
        if (node) events.push({ role: 'user', node });
      }
      for (const node of rList) {
        if (node) events.push({ role: 'model', node });
      }
      if (events.length === 0) return [];
      if (events.length === 1) {
        const ev = events[0];
        return [ev.role === 'user'
          ? { uNode: ev.node, rNode: null, turnNode: scopeNode || ev.node }
          : { uNode: null, rNode: ev.node, turnNode: scopeNode || ev.node }];
      }
      let hasOrderSignal = false;
      for (let i = 0; i < events.length && !hasOrderSignal; i += 1) {
        for (let j = i + 1; j < events.length; j += 1) {
          if (compareDocOrder(events[i].node, events[j].node, orderMap) !== 0) {
            hasOrderSignal = true;
            break;
          }
        }
      }
      if (!hasOrderSignal) {
        // Minimal mock fallback with zero DOM position APIs: pair by index without dropping gaps.
        const total = Math.max(uList.length, rList.length);
        const fallbackPairs = [];
        for (let i = 0; i < total; i += 1) {
          const uNode = uList[i] || null;
          const rNode = rList[i] || null;
          fallbackPairs.push({ uNode, rNode, turnNode: scopeNode || rNode || uNode });
        }
        return fallbackPairs;
      }
      const indexed = events.map((ev, origIdx) => ({ ...ev, origIdx }));
      indexed.sort((a, b) => {
        const cmp = compareDocOrder(a.node, b.node, orderMap);
        if (cmp !== 0) return cmp;
        if (a.role !== b.role) return a.role === 'user' ? -1 : 1;
        return a.origIdx - b.origIdx;
      });
      const pairs = [];
      let pendingUser = null;
      for (const ev of indexed) {
        if (ev.role === 'user') {
          if (pendingUser) {
            pairs.push({ uNode: pendingUser, rNode: null, turnNode: scopeNode || pendingUser });
          }
          pendingUser = ev.node;
        } else {
          if (pendingUser) {
            pairs.push({ uNode: pendingUser, rNode: ev.node, turnNode: scopeNode || ev.node || pendingUser });
            pendingUser = null;
          } else {
            pairs.push({ uNode: null, rNode: ev.node, turnNode: scopeNode || ev.node });
          }
        }
      }
      if (pendingUser) {
        pairs.push({ uNode: pendingUser, rNode: null, turnNode: scopeNode || pendingUser });
      }
      return pairs;
    };

    const isProvisionalTurnId = (id) => {
      const s = String(id || '').trim();
      return !s || /^(?:undefined|null|user-query-content-(?:undefined|null)?)$/i.test(s);
    };

    const collectTurnPairs = (orderMap, { detectDuplicateIds = false } = {}) => {
      const respNodes = selectRoleNodes(document, respSels);
      const collected = [];
      let duplicate = false;
      const containers = Array.from(document.querySelectorAll(containerSel));
      if (containers.length > 0) {
        const seenIds = detectDuplicateIds ? new Set() : null;
        for (let i = 0; i < containers.length; i += 1) {
          const c = containers[i];
          if (seenIds) {
            const cid = getRespId(c);
            if (!isProvisionalTurnId(cid)) {
              if (seenIds.has(cid)) { duplicate = true; break; }
              seenIds.add(cid);
            }
          }
          let uNodes = selectRoleNodes(c, userSels);
          let rNodes = selectRoleNodes(c, respSels);
          if (uNodes.length === 0 && typeof c.querySelector === 'function') {
            const uFallback = userSels.map((s) => c.querySelector(s)).find(Boolean) || null;
            if (uFallback) uNodes = [uFallback];
          }
          if (rNodes.length === 0 && typeof c.querySelector === 'function') {
            const rFallback = respSels.map((s) => c.querySelector(s)).find(Boolean) || null;
            if (rFallback) rNodes = [rFallback];
          }
          const pairs = pairNodesInDocOrder(uNodes, rNodes, orderMap, c);
          if (pairs.length > 0) {
            for (const p of pairs) collected.push(p);
          } else if (getRespId(c)) {
            // Preserve identified empty container slot so ledger can detect the gap.
            collected.push({ uNode: null, rNode: null, turnNode: c });
          }
        }
      } else {
        const userNodes = selectRoleNodes(document, userSels);
        if (detectDuplicateIds) {
          const seenIds = new Set();
          for (const u of userNodes) {
            const uid = getUserId(u);
            if (!isProvisionalTurnId(uid)) {
              if (seenIds.has(uid)) { duplicate = true; break; }
              seenIds.add(uid);
            }
          }
        }
        if (!duplicate) {
          const pairs = pairNodesInDocOrder(userNodes, respNodes, orderMap, null);
          for (const p of pairs) collected.push(p);
        }
      }
      return { respNodes, pairs: collected, duplicate };
    };`;

export function buildReadConversationTurnsScript({ recovery = false } = {}) {
  return `(() => {
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    const bodySels = ${JSON.stringify(GEMINI_RESPONSE_BODY_SELECTORS)};
    const noiseAncestorSel = ${JSON.stringify(GEMINI_NOISE_ANCESTOR_SELECTOR)};
    const userSels = ${JSON.stringify(GEMINI_USER_SELECTORS)};
    const userTextSels = ${JSON.stringify(GEMINI_USER_TEXT_SELECTORS)};
    const userAttachmentSels = ${JSON.stringify(GEMINI_USER_ATTACHMENT_SELECTORS)};
    ${ASSISTANT_ATTACHMENTS}
    const thoughtSel = ${JSON.stringify(GEMINI_THOUGHT_SELECTORS.join(', '))};
    const containerSel = ${JSON.stringify(GEMINI_CONVERSATION_CONTAINER_SELECTORS.join(', '))};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_IS_NOISE_EL_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_GET_USER_ID_PREAMBLE}
    ${DOM_COMPARE_DOC_ORDER_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_ATTACHMENTS_PREAMBLE}
    ${DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}
    ${DOM_EXTRACT_PLAIN_PREAMBLE}
    ${DOM_EXTRACT_USER_TEXT_PREAMBLE}
    ${DOM_EXTRACT_THOUGHTS_PREAMBLE}
    ${DOM_EXTRACT_BODY_PANELS_PREAMBLE}
    ${DOM_EXTRACT_ASSISTANT_CONTENT_PREAMBLE}
    ${DOM_HISTORY_EDIT_PREAMBLE}
    ${DOM_RESPONSE_STATUS}
    ${DOM_CONVERSATION_TURNS_PREAMBLE}

    const orderMap = buildDocOrderMap();
    const { respNodes, pairs } = collectTurnPairs(orderMap);
    const busy = isPageBusy(respNodes.length > 0 ? respNodes[respNodes.length - 1] : null, respNodes.length > 0);
    const turns = pairs.map((p, idx) => extractPair(p.uNode, p.rNode, idx, p.turnNode));
    ${recovery ? `${DOM_NORM_FINGERPRINT_PREAMBLE}
    const seen = new Set();
    for (const turn of turns) {
      const fingerprint = normalizeFingerprint(turn.assistantText);
      if (fingerprint.length > 24 && seen.has(fingerprint)) turn.recycledText = true;
      if (fingerprint) seen.add(fingerprint);
    }` : ''}
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const title = (typeof document !== 'undefined' && document.title) || '';
    return { busy, href, title, turns, editing: historyEditing() };
  })()`;
}

// Strictly read-only polling script for watch_reply. Never registers observers,
// clicks, focuses, touches storage, or reads composer/edit draft contents.
export function buildWatchReplyScript({ expectedChatId, expectedAccountIndex } = {}) {
  const { enforce, target } = normalizeExpectedChatId(expectedChatId);
  const enforceAccount = enforce || expectedAccountIndex !== undefined;
  const expectedAcct = expectedAccountIndex !== undefined ? String(expectedAccountIndex || '') : '';
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    const bodySels = ${JSON.stringify(GEMINI_RESPONSE_BODY_SELECTORS)};
    const noiseAncestorSel = ${JSON.stringify(GEMINI_NOISE_ANCESTOR_SELECTOR)};
    const userSels = ${JSON.stringify(GEMINI_USER_SELECTORS)};
    const userTextSels = ${JSON.stringify(GEMINI_USER_TEXT_SELECTORS)};
    const userAttachmentSels = ${JSON.stringify(GEMINI_USER_ATTACHMENT_SELECTORS)};
    ${ASSISTANT_ATTACHMENTS}
    const thoughtSel = ${JSON.stringify(GEMINI_THOUGHT_SELECTORS.join(', '))};
    const containerSel = ${JSON.stringify(GEMINI_CONVERSATION_CONTAINER_SELECTORS.join(', '))};
    const enforceTarget = ${JSON.stringify(enforce)};
    const targetChatId = ${JSON.stringify(target)};
    const enforceAccount = ${JSON.stringify(enforceAccount)};
    const targetAccountIndex = ${JSON.stringify(expectedAcct)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_DETECT_NEEDS_LOGIN_PREAMBLE}
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    ${DOM_HISTORY_EDIT_PREAMBLE}

    const extractAccountIndexInPage = (urlStr) => {
      try {
        const u = new URL(String(urlStr || ''));
        if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'gemini.google.com') return '';
        const m = u.pathname.match(/^\\/u\\/(\\d+)(?:\\/|$)/);
        return m ? m[1] : '';
      } catch (_) {
        return '';
      }
    };
    const matchesExpectedAccount = (urlStr) => {
      if (!enforceAccount) return true;
      const actual = extractAccountIndexInPage(urlStr);
      return targetAccountIndex ? actual === targetAccountIndex : (!actual || actual === '0');
    };

    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    let inputFound = false;
    for (const sel of inputSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && !el.closest?.(excludedComposerAncestors)) {
          inputFound = true;
          break;
        }
      }
      if (inputFound) break;
    }
    if (detectNeedsLogin(inputFound)) {
      return { status: 'needs_login', needsLogin: true, ready: false, href };
    }
    if (enforceTarget && (!targetChatId || extractGeminiChatIdInPage(href) !== targetChatId)) {
      return { status: 'tab_navigated', needsLogin: false, ready: inputFound, href };
    }
    if (!matchesExpectedAccount(href)) {
      return { status: 'tab_navigated', needsLogin: false, ready: inputFound, href };
    }
    if (historyEditing()) {
      return { status: 'editing', needsLogin: false, editing: true, ready: inputFound, href };
    }
    if (!inputFound) {
      return { status: 'unavailable', needsLogin: false, editing: false, ready: false, href };
    }

    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_IS_NOISE_EL_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_GET_USER_ID_PREAMBLE}
    ${DOM_COMPARE_DOC_ORDER_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_ATTACHMENTS_PREAMBLE}
    ${DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}
    ${DOM_EXTRACT_PLAIN_PREAMBLE}
    ${DOM_EXTRACT_USER_TEXT_PREAMBLE}
    ${DOM_EXTRACT_THOUGHTS_PREAMBLE}
    ${DOM_EXTRACT_BODY_PANELS_PREAMBLE}
    ${DOM_EXTRACT_ASSISTANT_CONTENT_PREAMBLE}
    ${DOM_NORM_FINGERPRINT_PREAMBLE}
    ${DOM_RESPONSE_STATUS}
    ${DOM_CONVERSATION_TURNS_PREAMBLE}

    const orderMap = buildDocOrderMap();
    const { respNodes, pairs, duplicate } = collectTurnPairs(orderMap, { detectDuplicateIds: true });
    if (duplicate) {
      return { status: 'ambiguous', needsLogin: false, editing: false, ready: true, href };
    }
    const busy = isPageBusy(respNodes.length > 0 ? respNodes[respNodes.length - 1] : null, respNodes.length > 0);
    const seen = new Set();
    const startIdx = Math.max(0, pairs.length - 2);
    for (let i = 0; i < startIdx; i += 1) {
      const p = pairs[i];
      if (!p.rNode) continue;
      const fingerprint = normalizeFingerprint(extractAssistantWithTerminal(p.rNode).assistantText);
      if (fingerprint) seen.add(fingerprint);
    }
    const turns = [];
    for (let i = startIdx; i < pairs.length; i += 1) {
      const p = pairs[i];
      const turn = extractPair(p.uNode, p.rNode, i, p.turnNode);
      const fingerprint = normalizeFingerprint(turn.assistantText);
      if (fingerprint.length > 24 && seen.has(fingerprint)) turn.recycledText = true;
      if (fingerprint) seen.add(fingerprint);
      turns.push(turn);
    }
    const countActivityNodes = (node) => {
      if (!node || node.nodeType !== 1) return 0;
      if (isNoiseEl(node)) return 0;
      if (typeof node.matches === 'function') {
        try { if (node.matches(thoughtSel)) return 0; } catch (_) {}
      }
      if (!isVisible(node)) return 0;
      let count = 1;
      for (const child of Array.from(node.childNodes || [])) {
        if (child && child.nodeType === 1) count += countActivityNodes(child);
      }
      return count;
    };
    const lastPair = pairs.length > 0 ? pairs[pairs.length - 1] : null;
    const lastTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    const activity = lastPair && lastPair.rNode
      ? countActivityNodes(lastPair.rNode) + (lastTurn && typeof lastTurn.assistantText === 'string' ? lastTurn.assistantText.length : 0)
      : 0;
    return { status: 'ok', ready: true, needsLogin: false, editing: false, busy, href, turns, activity };
  })()`;
}

export function buildCheckLoginStateScript() {
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_DETECT_NEEDS_LOGIN_PREAMBLE}
    let inputFound = false;
    for (const sel of inputSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) { inputFound = true; break; }
      }
      if (inputFound) break;
    }
    const needsLogin = detectNeedsLogin(inputFound);
    return {
      ready: inputFound,
      needsLogin,
      href: window.location.href,
      title: document.title,
    };
  })()`;
}

// CDP detaches between turns. Observe committed SPA navigations in the tab
// itself, without polling, intercepting clicks or wrapping the site's history.
const TAB_WATCH = '__localmcp_tab_navigation_v1';

function watchTab(key, href, doc, previousDoc, chatId) {
  const slot = Symbol.for(key);
  const nav = window.navigation;
  if (!nav?.currentEntry?.key || window.location.href !== href || performance.timeOrigin !== doc) return false;
  if (window[slot]) return !window[slot].taken && window[slot].from === previousDoc;

  let chat = chatId(href);
  if (previousDoc !== null) {
    // A clean pagehide in the previous document must belong to THIS load.
    // Back/forward, a subsequent reload after leaving, and a copied tab can't
    // establish ownership. Storage denial only disables reload recovery.
    const timing = performance.getEntriesByType('navigation')[0];
    if (!chat || timing?.type !== 'reload' || timing.name !== href || timing.redirectCount || doc <= previousDoc) return false;
    const ticket = JSON.parse(window.sessionStorage.getItem(key));
    window.sessionStorage.removeItem(key);
    if (ticket?.doc !== previousDoc || ticket.entry !== nav.currentEntry.key || ticket.length !== nav.entries().length
        || !(ticket.at >= doc && ticket.at <= doc + performance.now())) return false;
  }

  const state = { taken: false, from: previousDoc };
  const account = url => new URL(url).pathname.match(/^\/u\/(\d+)(?:\/|$)/)?.[1] || '0';
  const initialAccount = account(href);
  // Capture these while the document is fully active. During pagehide the
  // Navigation API may already expose a null entry or an empty history.
  let entry = nav.currentEntry.key;
  let length = nav.entries().length;
  function abandon() {
    state.taken = true;
    nav.removeEventListener('navigate', navigating);
    nav.removeEventListener('currententrychange', changed);
    window.removeEventListener('pagehide', leaving);
  }
  function check(url) {
    if (url === href && !chat) return;
    const next = chatId(url);
    if (!next || (chat && next !== chat) || account(url) !== initialAccount) return abandon();
    // A new /app may transition once to its first chat. The host still
    // requires the journal's acknowledgement before converting the blank.
    chat = next;
  }
  function navigating(event) {
    if (event.navigationType !== 'reload') check(event.destination.url);
  }
  function changed() {
    check(window.location.href);
    entry = nav.currentEntry?.key;
    length = nav.entries().length;
  }
  function leaving(event) {
    abandon(); // A document restored from the back/forward cache stays protected.
    if (!chat || !entry || event.persisted) return;
    try {
      // One per-tab handoff. No URL, session ID, user content or credentials.
      window.sessionStorage.setItem(key, JSON.stringify({ doc, entry, length, at: doc + performance.now() }));
    } catch { /* storage unavailable */ }
  }
  nav.addEventListener('navigate', navigating);
  nav.addEventListener('currententrychange', changed);
  window.addEventListener('pagehide', leaving);
  window[slot] = state;
  return true;
}

export function buildWatchTabScript({ href, documentId }, previousDoc = null) {
  return `(() => {
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    try { return (${watchTab})(${JSON.stringify(TAB_WATCH)}, ${JSON.stringify(href)}, ${JSON.stringify(documentId)}, ${JSON.stringify(previousDoc)}, extractGeminiChatIdInPage); }
    catch { return false; }
  })()`;
}

export function buildReadyAndBaselineScript({ probe = false, forCleanup = false } = {}) {
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    ${probe ? '' : `const bodySels = ${JSON.stringify(GEMINI_RESPONSE_BODY_SELECTORS)};`}
    const noiseAncestorSel = ${JSON.stringify(GEMINI_NOISE_ANCESTOR_SELECTOR)};
    const userSels = ${JSON.stringify(GEMINI_USER_SELECTORS)};
    const userTextSels = ${JSON.stringify(GEMINI_USER_TEXT_SELECTORS)};
    const userAttachmentSels = ${JSON.stringify(GEMINI_USER_ATTACHMENT_SELECTORS)};
    const composerAttachmentSels = ${JSON.stringify(GEMINI_COMPOSER_ATTACHMENT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    const thoughtSel = ${JSON.stringify(GEMINI_THOUGHT_SELECTORS.join(', '))};
    const containerSel = ${JSON.stringify(GEMINI_CONVERSATION_CONTAINER_SELECTORS.join(', '))};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_IS_NOISE_EL_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_GET_USER_ID_PREAMBLE}
    ${DOM_COMPARE_DOC_ORDER_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_THOUGHTS_PREAMBLE}
    ${DOM_NORM_FINGERPRINT_PREAMBLE}
    ${DOM_EXTRACT_ATTACHMENTS_PREAMBLE}
    ${probe ? '' : ASSISTANT_ATTACHMENTS}
    ${probe ? '' : DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}
    ${DOM_EXTRACT_PLAIN_PREAMBLE}
    ${DOM_EXTRACT_USER_TEXT_PREAMBLE}
    ${probe ? '' : DOM_EXTRACT_BODY_PANELS_PREAMBLE}
    ${probe ? '' : DOM_EXTRACT_ASSISTANT_CONTENT_PREAMBLE}
    ${DOM_INSPECT_DRAFT_PREAMBLE}
    ${DOM_DETECT_NEEDS_LOGIN_PREAMBLE}

    const draftInfo = inspectComposerDraft();
    const inputFound = draftInfo.inputFound;
    const hasDraft = draftInfo.hasDraft;
    const respNodes = selectRoleNodes(document, respSels);
    const userNodes = selectRoleNodes(document, userSels);
    const responseCount = respNodes.length;
    const userQueryCount = userNodes.length;
    const responseIds = respNodes.map(getRespId).filter(Boolean);
    const responseTextHeads = [];
    const thoughtTextHeads = [];
    for (const r of ${probe ? 'respNodes.slice(-1)' : 'respNodes'}) {
      ${probe ? `const thoughtEl = typeof r.querySelector === 'function'
        ? r.querySelector(thoughtSel)
        : null;
      if (thoughtEl) {
        const tHead = normalizeFingerprint(extractThoughtsText(thoughtEl));
        if (tHead) thoughtTextHeads.push(tHead);
      }
      const panel = typeof r.querySelector === 'function'
        ? (r.querySelector('message-content .markdown.markdown-main-panel, message-content, .markdown-main-panel') || r)
        : r;
      const raw = normalizeFingerprint((panel && (panel.innerText || panel.textContent)) || '');
      if (raw) responseTextHeads.push(raw);` : `const assistant = extractAssistantContent(r, { skipEmptyInnerText: false });
      const tHead = normalizeFingerprint(assistant.thoughts);
      if (tHead) thoughtTextHeads.push(tHead);
      const raw = normalizeFingerprint(assistant.text);
      if (raw) responseTextHeads.push(raw);`}
    }
    const lastResp = respNodes.length > 0 ? respNodes[respNodes.length - 1] : null;
    const lastUserNode = userNodes.length > 0 ? userNodes[userNodes.length - 1] : null;
    const { text: lastUserText, plain: lastUserPlainText, attachmentCount: lastUserAttachmentCount } = extractUserParts(lastUserNode);
    const lastUserId = lastUserNode ? getUserId(lastUserNode) : '';
    const containers = Array.from(document.querySelectorAll(containerSel));
    let lastContainerId = '';
    if (containers.length > 0) {
      for (let i = containers.length - 1; i >= 0; i -= 1) {
        const cid = getRespId(containers[i]);
        if (cid) { lastContainerId = cid; break; }
      }
    }
    if (!lastContainerId) {
      const orderMap = buildDocOrderMap();
      if (lastResp && lastUserNode) {
        const cmp = compareDocOrder(lastUserNode, lastResp, orderMap);
        lastContainerId = cmp < 0
          ? (getRespId(lastResp) || lastUserId || '')
          : (cmp > 0 ? (lastUserId || getRespId(lastResp) || '') : (getRespId(lastResp) || lastUserId || ''));
      } else {
        lastContainerId = getRespId(lastResp) || lastUserId || '';
      }
    }
    const busy = isPageBusy(lastResp, Boolean(lastResp));
    const needsLogin = detectNeedsLogin(inputFound);
    ${forCleanup ? `const visibility = globalThis.performance?.getEntriesByType?.('visibility-state')?.at(-1);
    const hiddenForMs = visibility?.name === 'hidden' ? performance.now() - visibility.startTime : null;
    const background = document.hidden === true && document.visibilityState === 'hidden' && document.hasFocus?.() === false
      && (!visibility || hiddenForMs >= 60000)
      && !${visibleModelMenus}.length;` : ''}
    return {
      ready: inputFound,
      readyState: document.readyState || 'complete',
      documentId: globalThis.performance?.timeOrigin,
      tabTaken: window[Symbol.for('${TAB_WATCH}')]?.taken,
      hidden: document.hidden === true,
      ${forCleanup ? 'background, hiddenForMs,' : ''}
      busy,
      hasDraft,
      editing: draftInfo.editing,
      attachmentCount: draftInfo.attachmentCount,
      lastUserPlainText,
      lastUserAttachmentCount,
      responseCount,
      userQueryCount,
      responseIds,
      responseTextHeads,
      thoughtTextHeads,
      lastUserText,
      lastUserId,
      lastContainerId,
      needsLogin,
      href: window.location.href,
      title: document.title,
    };
  })()`;
}

export function buildCheckPageChatIdScript(expectedChatId) {
  const { enforce, target } = normalizeExpectedChatId(expectedChatId);
  return `(() => {
    const enforceExpectedChatId = ${JSON.stringify(enforce)};
    const expectedChatId = ${JSON.stringify(target)};
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    ${DOM_CHECK_TARGET_CHAT_PREAMBLE}
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const chatId = extractGeminiChatIdInPage(href);
    if (!matchesExpectedTarget(href, chatId, enforceExpectedChatId, expectedChatId)) {
      return {
        ok: false,
        code: 'CHAT_ID_MISMATCH',
        error: expectedChatId ? 'Gemini tab navigated away from expected chat.' : 'Gemini tab is not on blank /app page.',
        expectedChatId,
        chatId,
        href,
      };
    }
    return { ok: true, expectedChatId, chatId, href };
  })()`;
}

export function buildFocusInputScript(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const preserveDraft = Boolean(opts.preserveDraft);
  const allowUploadedAttachments = Boolean(opts.allowUploadedAttachments);
  const { enforce, target } = normalizeExpectedChatId(opts.expectedChatId);
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const composerAttachmentSels = ${JSON.stringify(GEMINI_COMPOSER_ATTACHMENT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    const preserveDraft = ${JSON.stringify(preserveDraft)};
    const allowUploadedAttachments = ${JSON.stringify(allowUploadedAttachments)};
    ${attachmentGuard(opts)}
    const enforceExpectedChatId = ${JSON.stringify(enforce)};
    const expectedChatId = ${JSON.stringify(target)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    ${DOM_CHECK_TARGET_CHAT_PREAMBLE}
    ${DOM_INSPECT_DRAFT_PREAMBLE}
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const chatId = extractGeminiChatIdInPage(href);
    if (!matchesExpectedTarget(href, chatId, enforceExpectedChatId, expectedChatId)) {
      return {
        ok: false,
        code: 'CHAT_ID_MISMATCH',
        error: expectedChatId
          ? 'Gemini tab navigated away from expected chat before focusing composer.'
          : 'Gemini tab is not on blank /app page before focusing composer.',
        expectedChatId,
        chatId,
        href,
      };
    }
    const draftInfo = inspectComposerDraft();
    const target = draftInfo.inputEl;
    if (draftInfo.editing) return { ok: false, code: 'HISTORY_EDITING', error: '网页正在修改历史提问，已暂停输入。', href, chatId };
    if (draftInfo.uploading) return { ok: false, code: 'UPLOAD_IN_PROGRESS', error: '网页正在上传附件，已暂停输入。', href, chatId };
    if (!target) {
      return {
        ok: false,
        code: 'INPUT_NOT_FOUND',
        error: 'Could not locate visible Gemini chat input box.',
        href,
        chatId,
      };
    }
    if (preserveDraft) {
      if (draftInfo.hasTextDraft) {
        return {
          ok: false,
          code: 'DRAFT_EXISTS',
          error: 'Refusing to overwrite existing Gemini composer draft text.',
          hasDraft: true,
          hasTextDraft: true,
          hasAttachments: draftInfo.hasAttachments,
          attachmentCount: draftInfo.attachmentCount,
          draftPreview: draftInfo.normalizedText.slice(0, 120),
          href,
          chatId,
        };
      }
      if (attachmentMismatch(draftInfo)) {
        return {
          ok: false,
          code: allowUploadedAttachments ? 'ATTACHMENT_MISMATCH' : 'DRAFT_ATTACHMENTS_EXIST',
          error: '网页附件与本次上传不一致，已暂停输入。',
          hasDraft: draftInfo.hasDraft,
          hasTextDraft: false,
          hasAttachments: draftInfo.hasAttachments,
          attachmentCount: draftInfo.attachmentCount,
          href,
          chatId,
        };
      }
    }
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'center' });
    if (typeof target.focus === 'function') target.focus();
    if (target.isContentEditable) {
      const hadDraft = !preserveDraft && Boolean((target.innerText || target.textContent || '').trim());
      const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
      if (sel && typeof document.createRange === 'function') {
        const range = document.createRange();
        range.selectNodeContents(target);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      if (hadDraft) {
        try {
          if (typeof document.execCommand === 'function') {
            document.execCommand('delete', false);
          } else {
            target.textContent = '';
          }
        } catch (_) {
          target.textContent = '';
        }
        target.dispatchEvent(new Event('input', { bubbles: true }));
      } else if (sel && sel.rangeCount > 0) {
        sel.getRangeAt(0).collapse(false);
      }
    }
    return {
      ok: true,
      hasDraft: draftInfo.hasDraft,
      hasTextDraft: draftInfo.hasTextDraft,
      hasAttachments: draftInfo.hasAttachments,
      attachmentCount: draftInfo.attachmentCount,
      href,
      chatId,
    };
  })()`;
}

export function buildVerifyComposerScript({
  expectedChatId,
  expectedText = '',
  requireText = false,
  allowUploadedAttachments = false,
  hasMention = false,
  mentionName = '',
  mentionTool = '',
  beforeTyping = false,
  clearEmptyMention = false,
  baseline,
  expectedAttachmentCount,
  attachmentToken,
} = {}) {
  const { enforce, target } = normalizeExpectedChatId(expectedChatId);
  const normalizedExpected = normalizeExpectedTextForScript(expectedText);
  const expectedLength = normalizedExpected.length;
  const mentionLower = String(mentionName || '').trim().replace(/^@+/, '').toLowerCase();
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const composerAttachmentSels = ${JSON.stringify(GEMINI_COMPOSER_ATTACHMENT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    const enforceExpectedChatId = ${JSON.stringify(enforce)};
    const expectedChatId = ${JSON.stringify(target)};
    const requireText = ${JSON.stringify(Boolean(requireText))};
    const allowUploadedAttachments = ${JSON.stringify(Boolean(allowUploadedAttachments))};
    const hasMention = ${JSON.stringify(Boolean(hasMention))};
    const mentionLower = ${JSON.stringify(mentionLower)};
    const expectedLength = ${expectedLength};
    const expectedExact = ${JSON.stringify(normalizedExpected)};
    ${attachmentGuard({ allowUploadedAttachments, expectedAttachmentCount, attachmentToken })}
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    ${DOM_CHECK_TARGET_CHAT_PREAMBLE}
    ${DOM_INSPECT_DRAFT_PREAMBLE}
    ${DOM_VERIFY_COMPOSER_TEXT_PREAMBLE}

    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const chatId = extractGeminiChatIdInPage(href);
    const base = { href, chatId };
    if (!matchesExpectedTarget(href, chatId, enforceExpectedChatId, expectedChatId)) {
      return {
        ok: false,
        code: 'CHAT_ID_MISMATCH',
        error: expectedChatId
          ? 'Gemini tab navigated away from expected chat before submit.'
          : 'Gemini tab is not on blank /app page before submit.',
        expectedChatId,
        ...base,
      };
    }
    ${conversationGuard(baseline)}
    const draftInfo = inspectComposerDraft();
    if (!draftInfo.inputFound) {
      return {
        ok: false,
        code: 'INPUT_NOT_FOUND',
        error: 'Gemini chat input box disappeared before submit.',
        ...base,
      };
    }
    if (attachmentMismatch(draftInfo)) {
      return {
        ok: false,
        code: allowUploadedAttachments ? 'ATTACHMENT_MISMATCH' : 'DRAFT_ATTACHMENTS_EXIST',
        error: '网页附件与本轮待发附件不一致，已停止发送。',
        hasAttachments: draftInfo.hasAttachments,
        attachmentCount: draftInfo.attachmentCount,
        ...base,
      };
    }
    const uploading = draftInfo.uploading;
    if (uploading) {
      return {
        ok: false,
        code: 'UPLOAD_IN_PROGRESS',
        error: 'Composer attachment upload is still in progress.',
        uploading: true,
        hasAttachments: draftInfo.hasAttachments,
        attachmentCount: draftInfo.attachmentCount,
        ...base,
      };
    }
    const actualNorm = draftInfo.normalizedText;
    const verifyTextRes = verifyExpectedComposerText(draftInfo, expectedExact, {
      requireText,
      hasMention,
      mentionLower,
      mentionTool: ${JSON.stringify(mentionTool)},
      beforeTyping: ${JSON.stringify(beforeTyping)},
    });
    const textMatches = verifyTextRes.ok;
    if (!verifyTextRes.ok) {
      return {
        ok: false,
        code: verifyTextRes.code,
        error: verifyTextRes.error,
        textLength: actualNorm.length,
        expectedLength,
        textMatches: false,
        hasAttachments: draftInfo.hasAttachments,
        attachmentCount: draftInfo.attachmentCount,
        ...base,
      };
    }
    ${clearEmptyMention && beforeTyping && !expectedLength && hasMention && mentionTool ? `
    // The same focused connector, verified empty body, unchanged conversation
    // and zero previews were checked together in this evaluation.
    const input = draftInfo.inputEl;
    const sel = window.getSelection?.();
    if (!sel || !input.isContentEditable || draftInfo.hasAttachments || !document.execCommand) return { ok: false };
    const range = document.createRange();
    range.selectNodeContents(input);
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    ` : ''}
    if (${JSON.stringify(beforeTyping && expectedLength > 0)} && draftInfo.inputEl.isContentEditable) {
      const sel = window.getSelection();
      if (!sel) return { ok: false, code: 'INPUT_NOT_FOCUSED', error: '无法核对输入光标。' };
      const range = document.createRange();
      range.selectNodeContents(draftInfo.inputEl);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return {
      ok: true,
      inputFound: true,
      hasDraft: draftInfo.hasDraft,
      hasTextDraft: draftInfo.hasTextDraft,
      hasAttachments: draftInfo.hasAttachments,
      attachmentCount: draftInfo.attachmentCount,
      uploading: false,
      mentionTool: draftInfo.chipTool,
      textLength: actualNorm.length,
      textMatches,
      ...base,
    };
  })()`;
}

function finalSelectionGuard(selection) {
  if (!selection) return '';
  return `
    const picker = ${buildDetectModelSwitcherScript(selection.modelLabel, { open: false })};
    if (!picker.alreadySelected || (${selection.reasoningEffort !== undefined} && (picker.reasoningEffort
        ? picker.reasoningEffort !== ${JSON.stringify(selection.reasoningEffort)}
        : picker.currentText !== ${JSON.stringify(selection.currentText)}))) {
      return { clicked: false, blocked: true, code: 'MODEL_SELECTION_CHANGED', error: '发送前网页模型或推理等级发生变化，请检查网页草稿并重新选择。' };
    }`;
}

export function buildClickSendScript(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const { enforce, target } = normalizeExpectedChatId(opts.expectedChatId);
  const verifyState = opts.expectedText !== undefined || opts.requireText !== undefined || opts.allowUploadedAttachments !== undefined;
  const normalizedExpected = verifyState ? normalizeExpectedTextForScript(opts.expectedText) : '';
  const requireText = Boolean(opts.requireText);
  const allowUploadedAttachments = Boolean(opts.allowUploadedAttachments);
  const hasMention = Boolean(opts.hasMention);
  const mentionLower = String(opts.mentionName || '').trim().replace(/^@+/, '').toLowerCase();
  return `(() => {
    const sendSels = ${JSON.stringify(GEMINI_SEND_SELECTORS)};
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const composerAttachmentSels = ${JSON.stringify(GEMINI_COMPOSER_ATTACHMENT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    const enforceExpectedChatId = ${JSON.stringify(enforce)};
    const expectedChatId = ${JSON.stringify(target)};
    const verifyState = ${JSON.stringify(verifyState)};
    const requireText = ${JSON.stringify(requireText)};
    const allowUploadedAttachments = ${JSON.stringify(allowUploadedAttachments)};
    const hasMention = ${JSON.stringify(hasMention)};
    const mentionLower = ${JSON.stringify(mentionLower)};
    const expectedExact = ${JSON.stringify(normalizedExpected)};
    ${attachmentGuard(opts)}
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    ${DOM_CHECK_TARGET_CHAT_PREAMBLE}
    ${DOM_INSPECT_DRAFT_PREAMBLE}
    ${DOM_VERIFY_COMPOSER_TEXT_PREAMBLE}
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const chatId = extractGeminiChatIdInPage(href);
    if (!matchesExpectedTarget(href, chatId, enforceExpectedChatId, expectedChatId)) {
      return {
        clicked: false,
        blocked: true,
        code: 'CHAT_ID_MISMATCH',
        error: expectedChatId
          ? 'Gemini tab navigated away from expected chat before clicking send.'
          : 'Gemini tab is not on blank /app page before clicking send.',
        expectedChatId,
        chatId,
        href,
      };
    }
    ${conversationGuard(opts.baseline)}
    ${finalSelectionGuard(opts.verifiedSelection)}
    let verified = !verifyState;
    if (verifyState) {
      const draftInfo = inspectComposerDraft();
      if (!draftInfo.inputFound) {
        return { clicked: false, blocked: true, verified: false, code: 'INPUT_NOT_FOUND', error: 'Gemini chat input box disappeared before clicking send.', chatId, href };
      }
      if (attachmentMismatch(draftInfo)) {
        return {
          clicked: false,
          blocked: true,
          verified: false,
          code: allowUploadedAttachments ? 'ATTACHMENT_MISMATCH' : 'DRAFT_ATTACHMENTS_EXIST',
          error: '发送前附件发生变化，已停止发送。',
          hasAttachments: draftInfo.hasAttachments,
          attachmentCount: draftInfo.attachmentCount,
          chatId,
          href,
        };
      }
      const uploading = draftInfo.uploading;
      if (uploading) {
        return {
          clicked: false,
          blocked: true,
          verified: false,
          code: 'UPLOAD_IN_PROGRESS',
          error: 'Composer attachment upload is still in progress.',
          uploading: true,
          chatId,
          href,
        };
      }
      const verifyTextRes = verifyExpectedComposerText(draftInfo, expectedExact, {
        requireText,
        hasMention,
        mentionLower,
        mentionTool: ${JSON.stringify(opts.mentionTool || '')},
      });
      if (!verifyTextRes.ok) {
        return {
          clicked: false,
          blocked: true,
          verified: false,
          code: verifyTextRes.code,
          error: verifyTextRes.error,
          textLength: draftInfo.normalizedText.length,
          expectedLength: expectedExact.length,
          chatId,
          href,
        };
      }
      verified = true;
    }
    const composerEl = findVisibleInput();
    const inputFocused = Boolean(composerEl && isInsideEl(document.activeElement, composerEl));
    const composerScope = composerScopeOf(composerEl);
    const candidates = new Map();
    for (const sel of sendSels) {
      for (const el of composerScope.querySelectorAll(sel)) {
        if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        if (el.closest?.(excludedComposerAncestors)) continue;
        const label = String(el.getAttribute('aria-label') || '').trim();
        if (label && !/^(?:send(?: (?:message|prompt))?|发送(?:消息|提示(?:词)?)?)$/i.test(label)) continue;
        if (!candidates.has(el)) candidates.set(el, sel);
      }
    }
    if (composerEl && candidates.size === 1) {
      const [el, selector] = candidates.entries().next().value;
      el.click();
      return { clicked: true, verified, selector, chatId, href, inputFocused, scoped: composerScope !== document };
    }
    return { clicked: false, verified, chatId, href, inputFocused };
  })()`;
}

export function buildClickStopScript(expectedChatId) {
  const { enforce, target } = normalizeExpectedChatId(expectedChatId);
  return `(() => {
    const stopSels = ${JSON.stringify(GEMINI_STOP_SELECTORS)};
    const enforceExpectedChatId = ${JSON.stringify(enforce)};
    const expectedChatId = ${JSON.stringify(target)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    ${DOM_CHECK_TARGET_CHAT_PREAMBLE}
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const chatId = extractGeminiChatIdInPage(href);
    if (!matchesExpectedTarget(href, chatId, enforceExpectedChatId, expectedChatId)) {
      return {
        clicked: false,
        blocked: true,
        code: 'CHAT_ID_MISMATCH',
        error: expectedChatId
          ? 'Gemini tab navigated away from expected chat before clicking stop.'
          : 'Gemini tab is not on blank /app page before clicking stop.',
        expectedChatId,
        chatId,
        href,
      };
    }
    for (const sel of stopSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) {
          const btn = el.closest('button') || el;
          btn.click();
          return { clicked: true, chatId, href };
        }
      }
    }
    return { clicked: false, chatId, href };
  })()`;
}

export function buildReadResponseScript(
  baselineCount,
  baselineIds = [],
  baselineTextHeads = [],
  baselineThoughtHeads = [],
  baselineUserCount = 0,
  options = {},
) {
  const opts = options && typeof options === 'object' ? options : {};
  const baselineLastUserId = String(opts.baselineLastUserId || '').trim();
  const allowIdenticalShortReply = opts.allowIdenticalShortReply !== false;
  const finalRead = opts.finalRead === true;
  const reusable = opts.asReader === true;
  const inspectDraft = opts.inspectDraft === true;
  return `${reusable ? '(__finalRead) => {' : '(() => {'}
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    const bodySels = ${JSON.stringify(GEMINI_RESPONSE_BODY_SELECTORS)};
    const noiseAncestorSel = ${JSON.stringify(GEMINI_NOISE_ANCESTOR_SELECTOR)};
    const userSels = ${JSON.stringify(GEMINI_USER_SELECTORS)};
    const userTextSels = ${JSON.stringify(GEMINI_USER_TEXT_SELECTORS)};
    const userAttachmentSels = ${JSON.stringify(GEMINI_USER_ATTACHMENT_SELECTORS)};
    const thoughtSel = ${JSON.stringify(GEMINI_THOUGHT_SELECTORS.join(', '))};
    const pageErrorSels = ${JSON.stringify(GEMINI_PAGE_ERROR_SELECTORS)};
    ${ASSISTANT_ATTACHMENTS}
    const baselineIdList = ${JSON.stringify(Array.isArray(baselineIds) ? baselineIds.filter(Boolean) : [])};
    const baselineIdSet = new Set(baselineIdList);
    const baselineHeadList = ${JSON.stringify(Array.isArray(baselineTextHeads) ? baselineTextHeads.filter((s) => typeof s === 'string' && s.trim().length > 0) : [])};
    const baselineThoughtHeadList = ${JSON.stringify(Array.isArray(baselineThoughtHeads) ? baselineThoughtHeads.filter((s) => typeof s === 'string' && s.trim().length > 0) : [])};
    const baselineUserQueryCount = ${Number(baselineUserCount) || 0};
    const baselineLastUserIdStr = ${JSON.stringify(baselineLastUserId)};
    const allowIdenticalShortReply = ${JSON.stringify(allowIdenticalShortReply)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_IS_NOISE_EL_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_GET_USER_ID_PREAMBLE}
    ${DOM_COMPARE_DOC_ORDER_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_EXTRACT_THOUGHTS_PREAMBLE}
    ${DOM_NORM_FINGERPRINT_PREAMBLE}
    ${DOM_EXTRACT_ATTACHMENTS_PREAMBLE}
    ${DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}
    ${DOM_EXTRACT_PLAIN_PREAMBLE}
    ${DOM_EXTRACT_USER_TEXT_PREAMBLE}
    ${DOM_EXTRACT_BODY_PANELS_PREAMBLE}
    ${DOM_EXTRACT_ASSISTANT_CONTENT_PREAMBLE}
    ${DOM_RESPONSE_STATUS}
    ${inspectDraft ? `const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const composerAttachmentSels = ${JSON.stringify(GEMINI_COMPOSER_ATTACHMENT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    ${DOM_INSPECT_DRAFT_PREAMBLE}` : DOM_HISTORY_EDIT_PREAMBLE}

    const nodes = selectRoleNodes(document, respSels);
    const userNodes = selectRoleNodes(document, userSels);
    const count = nodes.length;
    const userQueryCount = userNodes.length;
    const lastNodeCandidate = nodes.length > 0 ? nodes[nodes.length - 1] : null;
    const lastUserNode = userNodes.length > 0 ? userNodes[userNodes.length - 1] : null;
    const lastId = getRespId(lastNodeCandidate);
    const lastUserId = lastUserNode ? getUserId(lastUserNode) : '';
    const { text: lastUserText, plain: lastUserPlainText, attachmentCount: lastUserAttachmentCount } = extractUserParts(lastUserNode);
    const orderMap = buildDocOrderMap();
    const userIdAdvanced = Boolean(baselineLastUserIdStr && lastUserId && lastUserId !== baselineLastUserIdStr);

    let hasNew = (baselineIdSet.size > 0 && lastId)
      ? !baselineIdSet.has(lastId)
      : (count > ${Number(baselineCount) || 0});

    let docOrderUserBeforeResp = false;
    if (lastNodeCandidate && lastUserNode) {
      const cmp = compareDocOrder(lastUserNode, lastNodeCandidate, orderMap);
      if (cmp < 0) {
        docOrderUserBeforeResp = true;
      } else if (cmp > 0) {
        // Structural DOM order guard: latest user-query appears AFTER latest model-response,
        // so the new reply node has not mounted yet and lastNodeCandidate belongs to an earlier turn.
        hasNew = false;
      }
    }
    if (hasNew && !userIdAdvanced && baselineUserQueryCount > 0 && userQueryCount > 0 && userQueryCount <= baselineUserQueryCount && count <= ${Number(baselineCount) || 0}) {
      hasNew = false;
    }

    let sameNewContainer = false;
    if (hasNew && lastNodeCandidate && lastUserNode && lastId && !baselineIdSet.has(lastId)) {
      if (lastUserId && lastUserId === lastId) {
        sameNewContainer = true;
      } else if (typeof lastNodeCandidate.closest === 'function' && typeof lastUserNode.closest === 'function') {
        try {
          const rc = lastNodeCandidate.closest('.conversation-container');
          const uc = lastUserNode.closest('.conversation-container');
          if (rc && uc && rc === uc) sameNewContainer = true;
        } catch (_) {}
      }
    }
    const userTurnAdvanced = Boolean(
      (baselineUserQueryCount > 0 && userQueryCount > baselineUserQueryCount) ||
      userIdAdvanced ||
      sameNewContainer
    );
    const isConfirmedNewTurn = Boolean(
      hasNew &&
      userTurnAdvanced &&
      (docOrderUserBeforeResp || sameNewContainer)
    );

    const busy = isPageBusy(lastNodeCandidate, Boolean(hasNew && lastNodeCandidate));
    let text = '';
    let thoughts = '';
    let recycledText = false;
    if (hasNew && nodes.length > 0) {
      const last = nodes[nodes.length - 1];
      const assistant = extractAssistantContent(last, { skipEmptyInnerText: ${reusable ? '!__finalRead' : JSON.stringify(!finalRead)} });
      thoughts = assistant.thoughts;
      text = assistant.text;
      // A hidden panel can leave a visible attachment or paragraph behind.
      // Compare the full response too, without streaming the hidden content.
      const wholeText = text && assistant.skippedPanel && baselineHeadList.length
        ? extractAssistantContent(last, { skipEmptyInnerText: false }).text : text;
      const recycledFragment = wholeText !== text && matchesBaselineFingerprint(wholeText, baselineHeadList);
      // Reject recycled historical response/thoughts matching any prior turn's normalized fingerprint.
      // Exception: when this turn is structurally confirmed to be a brand-new turn (new user query
      // strictly preceding this response or sharing a brand-new container) and generation is idle,
      // allow legitimate exact short replies (<= 24 normalized chars) repeating a prior short reply.
      if (text && (recycledFragment || matchesBaselineFingerprint(text, baselineHeadList))) {
        const allowSameShort = Boolean(
          allowIdenticalShortReply &&
          !busy &&
          isConfirmedNewTurn &&
          isExactShortBaselineMatch(text, baselineHeadList, 24)
        );
        if (recycledFragment || !allowSameShort) {
          text = '';
          thoughts = '';
          recycledText = true;
        }
      }
      if (thoughts && matchesBaselineFingerprint(thoughts, baselineThoughtHeadList)) {
        thoughts = '';
      }
    }
    let pageError = '';
    if (!text && !busy) {
      for (const esel of pageErrorSels) {
        for (const el of document.querySelectorAll(esel)) {
          if (!isVisible(el) || el.closest?.('message-content, .markdown, user-query, model-thoughts')) continue;
          const response = el.closest?.('model-response, [data-message-author-role="model"]');
          if (response && (!hasNew || !isInsideEl(el, lastNodeCandidate))) continue;
          const msg = String(el.innerText || el.textContent || '').trim();
          if (msg && /something went wrong|error|limit|try again|unavailable|出了点问题|错误|上限|请重试|无法/i.test(msg)) {
            pageError = msg.slice(0, 240);
            break;
          }
        }
      }
    }
    return {
      count,
      hasNew,
      ${inspectDraft ? 'hasDraft: inspectComposerDraft().hasDraft,' : ''}
      editing: historyEditing(),
      terminal: hasNew && !busy ? terminalStatus(lastNodeCandidate) : '',
      containerId: lastId,
      lastUserText,
      lastUserPlainText,
      lastUserAttachmentCount,
      lastUserId,
      userQueryCount,
      text,
      thoughts,
      recycledText,
      busy,
      pageError,
      href: window.location.href,
      title: document.title,
    };
  }${reusable ? '' : ')()'}`;
}

export function buildClickMentionOptionScript(mentionName) {
  const target = String(mentionName || '').trim().replace(/^@+/, '');
  return `(() => {
    const targetLower = ${JSON.stringify(target.toLowerCase())};
    if (!targetLower) return { selected: false };
    const sels = ${JSON.stringify(GEMINI_MENTION_OPTION_SELECTORS)};
    const excludedAncestors = ${JSON.stringify(GEMINI_EXCLUDED_MENTION_ANCESTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    const isExcluded = (el) => {
      if (!el || typeof el.closest !== 'function') return false;
      try { return Boolean(el.closest(excludedAncestors)); } catch (_) { return false; }
    };
    const popupRoot = typeof document.querySelector === 'function'
      ? document.querySelector('.at-mentions-menu-redesign-panel, .at-mentions-v2-panel')
      : null;
    const searchRoot = (popupRoot && isVisible(popupRoot)) ? popupRoot : document;
    const candidates = [];
    const seen = new Set();
    const activeSels = searchRoot === popupRoot
      ? ['[role="menuitem"]', '[role="option"]', 'button', 'mat-option', '.mat-mdc-option', '.mention-item']
      : sels.filter(s => /(?:mention|extension|mat-option)/.test(s));
    for (const sel of activeSels) {
      for (const el of searchRoot.querySelectorAll(sel)) {
        if (!isVisible(el) || isExcluded(el) || seen.has(el)) continue;
        seen.add(el);
        if (el.disabled || (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true')) continue;
        const txt = String(el.innerText || el.textContent || '').trim();
        if (!txt) continue;
        const [label, ...detail] = txt.split(/\\r?\\n/).map(s => s.trim());
        if (label.replace(/^@/, '').toLowerCase() !== targetLower) continue;
        if (detail.some(s => /^(?:关联|连接|添加|重新关联|connect|link|add|reconnect)$/i.test(s))) continue;
        const key = String(el.getAttribute?.('data-item-key') || '');
        const parts = key.match(/^\\d+:([^:]+)::(.+)$/);
        if (parts && parts[2].trim().toLowerCase() !== targetLower) continue;
        const tool = el.getAttribute?.('data-mention-tool-name') || parts?.[1] || '';
        candidates.push({ el, txt: label, tool });
      }
    }
    if (candidates.length !== 1) return { selected: false };
    const best = candidates[0];
    best.el.click();
    return { selected: true, text: best.txt, tool: best.tool };
  })()`;
}

// A reload or account switch can still look like a blank /app. Check inside
// the same evaluation that would click a control or read its selected state.
export function guardPickerPage(script, page) {
  if (!Number.isFinite(page?.documentId)) return script;
  return `(() => {
    if (globalThis.performance?.timeOrigin !== ${JSON.stringify(page.documentId)}
        ${page.tabTaken ? '' : `|| window[Symbol.for('${TAB_WATCH}')]?.taken === true`}
        || window.location.href !== ${JSON.stringify(page.href)}) return { code: 'CHAT_ID_MISMATCH' };
    return ${script};
  })()`;
}

function pickerTargetGuard(expectedChatId) {
  if (expectedChatId === undefined) return '';
  return `const targetCheck = ${buildCheckPageChatIdScript(expectedChatId)};
    if (!targetCheck.ok) return targetCheck;`;
}

const visibleModelMenus = `Array.from(document.querySelectorAll('gem-menu[data-test-id="gem-mode-menu"]'))
      .filter(el => isVisible(el) && el.getAttribute('data-visible') !== 'false' && el.getAttribute('aria-hidden') !== 'true')`;

// A model overlay can render later than its trigger. While waiting, never
// mistake an unrelated navigation menu or the @-mention popup for a model.
const modelRows = `
    const menus = ${visibleModelMenus};
    const modeMenu = menus.length === 1 ? menus[0] : null;
    const elements = modeMenu ? modeMenu.querySelectorAll('[role="menuitemradio"]')
      : menus.length ? [] : document.querySelectorAll(${JSON.stringify(GEMINI_MODEL_OPTION_SELECTORS.join(', '))});
    const enabledRow = el => isVisible(el) && !el.disabled && !el.hasAttribute?.('disabled') && el.getAttribute('aria-disabled') !== 'true'
      && el.getAttribute('aria-hidden') !== 'true' && !el.closest?.('[value="thinking_level"]')
      && !el.closest?.(${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)})
      && (modeMenu || !el.closest?.('gem-menu'));`;

export function buildOpenModelMenuScript(expectedChatId, { retry = false } = {}) {
  return `(() => {
    ${pickerTargetGuard(expectedChatId)}
    const sels = ${JSON.stringify(GEMINI_MODEL_SWITCHER_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    if (${visibleModelMenus}.length) return { found: true, openedMenu: false, alreadyOpen: true };
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true'
            || el.closest?.(${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)})) continue;
        const raw = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
        const firstLine = raw.split(/\\r?\\n/).map((s) => s.trim()).find(Boolean) || raw;
        const button = el.querySelector?.('button');
        if (button?.disabled || button?.getAttribute('aria-disabled') === 'true') continue;
        (${JSON.stringify(retry)} && button ? button : el).click();
        return { found: true, openedMenu: true, currentText: firstLine };
      }
    }
    return { found: false, openedMenu: false };
  })()`;
}

export function buildReadModelMenuOptionsScript(expectedChatId) {
  return `(() => {
    ${pickerTargetGuard(expectedChatId)}
    const ignoreRe = /^(upgrade|learn more|manage|settings|help|feedback|thinking level|升级|了解更多|设置|帮助|反馈|思考等级)$/i;
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_PARSE_MODEL_ITEM_PREAMBLE}
    ${modelRows}
    const seen = new Set();
    const duplicates = new Set();
    const options = [];
    for (const el of elements) {
      if (!enabledRow(el)) continue;
      const modeId = typeof el.getAttribute === 'function' ? String(el.getAttribute('data-mode-id') || '').trim() : '';
      if (/^upsell_/i.test(modeId) || el.getAttribute('value') === 'thinking_level') continue;
      const raw = String(el.innerText || el.textContent || '').trim();
      if (!raw) continue;
      const lines = raw.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length === 0) continue;
      const { label, description } = parseModelItemText(lines);
      if (!label || label.length > 60 || ignoreRe.test(label)) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) { duplicates.add(key); continue; }
      seen.add(key);
      const ariaChecked = typeof el.getAttribute === 'function' && (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true');
      const classSelected = Boolean(el.classList && (el.classList.contains('selected') || el.classList.contains('mdc-list-item--selected') || el.classList.contains('mat-mdc-option-active')));
      const hasCheckIcon = Boolean(typeof el.querySelector === 'function' && el.querySelector('mat-icon[fonticon="check"], mat-icon[data-mat-icon-name="check"], .check-icon'));
      options.push({
        label,
        description,
        selected: el.getAttribute?.('aria-checked') === 'false' ? false : Boolean(ariaChecked || classSelected || hasCheckIcon),
        ...(modeId ? { modeId } : {}),
      });
    }
    const thinking = Array.from(modeMenu?.querySelectorAll('[value="thinking_level"]') || [])
      .find(el => isVisible(el) && el.getAttribute('aria-hidden') !== 'true');
    const hidden = document.hidden === true && document.visibilityState === 'hidden';
    return {
      options: options.filter(o => !duplicates.has(o.label.toLowerCase())), menu: menus.length > 0,
      menuCount: menus.length, hidden,
      background: hidden && document.hasFocus?.() === false,
      thinkingExpanded: thinking?.getAttribute('aria-expanded') === 'true',
      ambiguous: Array.from(duplicates),
      hasModelRows: Boolean(modeMenu?.querySelector?.('[data-mode-id]')),
      hasThinkingLevels: isVisible(thinking) && !thinking.disabled && !thinking.hasAttribute?.('disabled') && thinking.getAttribute('aria-disabled') !== 'true',
    };
  })()`;
}

// Chrome can keep the empty editor focused in a hidden window. Only toggle
// the dedicated control of this open popover, never send a key to the editor.
export function buildCloseHiddenModelMenuScript(expectedChatId, page, selection) {
  return `(() => {
    ${pickerTargetGuard(expectedChatId)}
    ${DOM_IS_VISIBLE_PREAMBLE}
    const menus = ${visibleModelMenus};
    if (menus.length !== 1 || document.hidden !== true || document.visibilityState !== 'hidden'
        || document.hasFocus?.() !== true || window.navigator?.userActivation?.isActive) return {};
    const menu = menus[0];
    const switcher = menu.closest('[data-test-id="bard-mode-popover-menu"]')?.closest('bard-mode-switcher');
    const triggers = Array.from(document.querySelectorAll('[data-test-id="bard-mode-menu-button"]')).filter(isVisible);
    const trigger = triggers[0];
    if (!switcher || switcher.closest(${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)})
        || triggers.length !== 1 || trigger.closest('bard-mode-switcher') !== switcher
        || switcher.matches(':hover') || trigger.disabled || trigger.getAttribute('aria-disabled') === 'true') return {};
    const active = document.activeElement;
    if (active !== document.body && !active?.matches('.ql-editor[contenteditable="true"]')) return {};
    const popups = document.querySelectorAll('gem-menu, [role="menu"], [role="listbox"], [role="dialog"], [aria-modal="true"], dialog[open]');
    if (Array.from(popups).some(el => isVisible(el) && el.closest('gem-menu') !== menu)) return {};
    const current = ${buildReadyAndBaselineScript({ probe: true })};
    if (!current.ready || current.needsLogin || current.busy || current.hasDraft || current.editing || current.attachmentCount
        || current.userQueryCount !== ${JSON.stringify(page?.userQueryCount)} || current.responseCount !== ${JSON.stringify(page?.responseCount)}) return {};
    ${selection ? `const levels = ${buildThinkingLevelScript({ modelLabel: selection.modelLabel })};
    if (levels.reasoningEffort !== ${JSON.stringify(selection.reasoningEffort)}) return {};` : ''}
    const button = trigger.matches('button') ? trigger : trigger.querySelector('button');
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true' || (button.form && button.type === 'submit')) return {};
    button.click();
    return { toggled: true };
  })()`;
}

export function buildDetectModelSwitcherScript(targetLabel, { open = true, expectedChatId } = {}) {
  const cleanTarget = String(targetLabel || '').replace(/\s+/g, ' ').trim();
  return `(() => {
    ${pickerTargetGuard(expectedChatId)}
    const targetLower = ${JSON.stringify(cleanTarget.toLowerCase())};
    if (!targetLower && ${JSON.stringify(open)}) return { found: false, alreadySelected: false };
    const sels = ${JSON.stringify(GEMINI_MODEL_SWITCHER_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_THINKING_LEVEL_PREAMBLE}
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const text = node => isVisible(node) ? norm(node.innerText || node.textContent) : '';
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const primary = text(el.querySelector?.('.picker-primary-text'));
        const secondary = text(el.querySelector?.('.picker-secondary-text'));
        const currentText = [primary, secondary].filter(Boolean).join(' ') || text(el) || norm(el.getAttribute?.('aria-label'));
        // A bare brand + model carries no effort information. Only a separate
        // level token or a Chinese suffix identifies a level on the button.
        const suffix = currentText.match(/(?:\\s+([a-z]+)|\\s*([低中高]))$/i);
        const reasoningEffort = effortId(suffix?.[1] || suffix?.[2]);
        let modelLabel = reasoningEffort ? currentText.slice(0, suffix.index).trim() : currentText;
        if (!targetLower.startsWith('gemini')) {
          modelLabel = modelLabel.replace(/^gemini(?:\\s+|(?=[a-z0-9\\u4e00-\\u9fff]))/i, '').trim();
        }
        const alreadySelected = Boolean(targetLower && modelLabel.toLowerCase() === targetLower);
        const result = { found: true, alreadySelected, currentText, modelLabel, reasoningEffort };
        if (alreadySelected || !${JSON.stringify(open)} || el.disabled || el.getAttribute?.('aria-disabled') === 'true') return result;
        el.click();
        return { ...result, openedMenu: true };
      }
    }
    return { found: false, alreadySelected: false };
  })()`;
}

// On Gemini the expandable thinking_level row owns its own menuitemradio
// children. Never look for a level by text elsewhere on the page.
export function buildThinkingLevelScript({ modelLabel = '', expectedChatId, expand = false, select = '' } = {}) {
  return `(() => {
    ${pickerTargetGuard(expectedChatId)}
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_THINKING_LEVEL_PREAMBLE}
    const menus = ${visibleModelMenus};
    if (menus.length !== 1) return { menu: menus.length > 0 };
    const menu = menus[0];
    const { options } = ${buildReadModelMenuOptionsScript()};
    const current = options.filter(o => o.selected);
    const expected = ${JSON.stringify(modelLabel.toLowerCase())};
    if (current.length !== 1 || (expected && current[0].label.toLowerCase() !== expected)) return { menu: true };
    const state = { menu: true, options, modelLabel: current[0].label };
    const enabled = el => !el.disabled && !el.hasAttribute?.('disabled') && el.getAttribute('aria-disabled') !== 'true' && el.getAttribute('aria-hidden') !== 'true';
    const groups = Array.from(menu.querySelectorAll('[value="thinking_level"]')).filter(el => isVisible(el) && el.getAttribute('aria-hidden') !== 'true');
    if (groups.length !== 1 || !enabled(groups[0]) || !enabled(menu)) return state;
    const group = groups[0];
    const radios = Array.from(group.querySelectorAll('[role="menuitemradio"]')).filter(el => isVisible(el) && el.getAttribute('aria-hidden') !== 'true');
    if (group.getAttribute('aria-busy') === 'true') return state;
    if (group.getAttribute('aria-expanded') === 'false' || !radios.length) {
      if (group.getAttribute('aria-expanded') === 'true') state.efforts = [];
      if (${JSON.stringify(expand)} && group.getAttribute('aria-expanded') !== 'true') {
        group.click();
        state.expanded = true;
      }
      return state;
    }
    const entries = radios.map(el => {
      const label = el.querySelector('.label')?.textContent || String(el.innerText || el.textContent || '').trim().split(/\\r?\\n/)[0];
      const id = effortId(label);
      const checked = el.getAttribute('aria-checked');
      const selected = checked === 'true' || (checked === null && el.classList.contains('selected'));
      return { el, id, selected, english: label.trim().toLowerCase() === id, available: id && enabled(el) && !el.getAttribute('data-mode-id') };
    });
    const unique = entries.filter(e => e.available && entries.filter(other => other.id === e.id).length === 1);
    const selected = entries.filter(e => e.selected);
    if (unique.length && (selected.length !== 1 || !unique.includes(selected[0]))) return state;
    if (!unique.length && entries.some(e => !e.id || e.available)) return state;
    state.efforts = unique.map(e => e.id);
    if (!unique.length) return state;
    if (unique.every(e => e.english)) state.effortLanguage = 'en';
    state.reasoningEffort = selected[0].id;
    const target = unique.find(e => e.id === ${JSON.stringify(select)});
    if (target && !target.selected) {
      target.el.click();
      state.clicked = true;
    }
    return state;
  })()`;
}

export function buildClickModelOptionScript(targetLabel, targetModeId = '', expectedChatId) {
  const cleanTarget = String(targetLabel || '').replace(/\s+/g, ' ').trim();
  const cleanModeId = String(targetModeId || '').trim();
  return `(() => {
    ${pickerTargetGuard(expectedChatId)}
    const targetLower = ${JSON.stringify(cleanTarget.toLowerCase())};
    const targetModeId = ${JSON.stringify(cleanModeId)};
    if (!targetLower) return { selected: false };
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_PARSE_MODEL_ITEM_PREAMBLE}
    ${modelRows}
    const matches = [];
    for (const el of elements) {
      if (!enabledRow(el)) continue;
      const modeId = typeof el.getAttribute === 'function' ? String(el.getAttribute('data-mode-id') || '').trim() : '';
      const itemVal = typeof el.getAttribute === 'function' ? String(el.getAttribute('value') || '').trim() : '';
      if (/^upsell_/i.test(modeId) || itemVal === 'thinking_level') continue;
      const txt = String(el.innerText || el.textContent || '').trim();
      if (!txt) continue;
      const lines = txt.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
      const parsedLabel = parseModelItemText(lines).label || txt;
      const labelLower = parsedLabel.toLowerCase();
      if (labelLower === targetLower) matches.push({ el, txt: parsedLabel, modeId });
    }
    if (matches.length !== 1 || (targetModeId && matches[0].modeId !== targetModeId)) return { selected: false };
    const best = matches[0];
    best.el.click();
    return { selected: true, text: best.txt, ...(best.modeId ? { modeId: best.modeId } : {}) };
  })()`;
}

/**
 * Locate the best native <input type="file"> for uploading images to Gemini Web's composer.
 * Intended to be evaluated with `returnByValue: false` so the returned RemoteObject can be
 * passed to `DOM.requestNode` -> `DOM.setFileInputFiles`.
 */
const uploadInspection = ({ mentionName = '', mentionTool = '' } = {}) => `
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const composerAttachmentSels = ${JSON.stringify(GEMINI_COMPOSER_ATTACHMENT_SELECTORS)};
    const excludedComposerAncestors = ${JSON.stringify(GEMINI_EXCLUDED_COMPOSER_ANCESTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_SELECT_ROLE_NODES_PREAMBLE}
    ${DOM_INSPECT_DRAFT_PREAMBLE}
    const draft = inspectComposerDraft();
    const expectedChip = ${JSON.stringify(mentionName.toLowerCase())};
    const expectedTool = ${JSON.stringify(mentionTool)};
    const occupied = draft.editing || (expectedChip ?
      (draft.chipCount !== 1 || !draft.chipVisible || draft.chipLabel.toLowerCase() !== expectedChip || !draft.chipTool
        || (expectedTool && draft.chipTool !== expectedTool) || !['', ' '].includes(draft.normalizedText)) : draft.hasTextDraft);
    const scope = composerScopeOf(draft.inputEl);`;

export function buildFindImageFileInputScript(options) {
  return `(() => {
    ${uploadInspection(options)}
    if (!draft.inputFound || occupied || draft.hasAttachments || draft.uploading) return null;
    const inputs = Array.from(scope.querySelectorAll('input[type="file"]')).filter(el => !el.disabled && !el.closest?.(excludedComposerAncestors));
    if (inputs.length === 0) return null;
    const imageSpecific = inputs.find((el) => /image\\//i.test(String(el.getAttribute('accept') || el.accept || '')));
    if (imageSpecific) return imageSpecific;
    const inUploader = inputs.find((el) => el.closest && el.closest('uploader, images-files-uploader'));
    return inUploader || null;
  })()`;
}

/**
 * Inspect composer upload preview state after calling `DOM.setFileInputFiles`.
 */
export function buildCheckUploadReadyScript(prevPreviewCount = 0, { count = 1, token = '', ...options } = {}) {
  return `(() => {
    ${uploadInspection(options)}
    const sendSels = ${JSON.stringify(GEMINI_SEND_SELECTORS)};
    ${DOM_EXTRACT_CHAT_ID_PREAMBLE}
    const { attachmentCount: previewCount, uploading, editing, hasTextDraft, inputFound } = draft;
    const sendReady = sendSels.some((sel) => {
      for (const el of scope.querySelectorAll(sel)) {
        if (isVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') return true;
      }
      return false;
    });
    const ready = inputFound && !occupied && !uploading && sendReady && previewCount === ${Number(prevPreviewCount) + Number(count)};
    const token = ${JSON.stringify(token)};
    if (ready && token) for (const preview of draft.previews) preview[Symbol.for('localmcp:upload')] = token;
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    const chatId = extractGeminiChatIdInPage(href);
    return {
      previewCount,
      uploading,
      sendReady,
      href,
      chatId,
      ready, editing, hasTextDraft, inputFound, occupied,
    };
  })()`;
}
