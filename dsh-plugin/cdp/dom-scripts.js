// Browser-side DOM selectors and Runtime.evaluate script builders for Gemini Web.
// All shared DOM helpers (isVisible, isNoiseEl, isInsideEl, isBusy, getRespId,
// extractCleanText, detectNeedsLogin, parseModelItemText) are defined once as
// composable preambles so DOM updates only need to be edited in one place.

export const GEMINI_INPUT_SELECTORS = [
  'rich-textarea .ql-editor[contenteditable="true"]',
  'div.ql-editor[contenteditable="true"]',
  'rich-textarea [role="textbox"]',
  '[contenteditable="true"][role="textbox"]',
];

export const GEMINI_SEND_SELECTORS = [
  'button.send-button:not([disabled])',
  'button[aria-label*="Send" i]:not([disabled])',
  'button[aria-label*="发送"]:not([disabled])',
  'button[data-test-id="send-button"]:not([disabled])',
  'button.submit:not([disabled])',
];

export const GEMINI_STOP_SELECTORS = [
  'button[aria-label*="Stop" i]',
  'button[aria-label*="停止"]',
  'button.send-button.stop',
  'mat-icon[fonticon="stop"]',
  'gem-icon[icon="stop"]',
  '.stop-icon',
  'button.stop-button',
];

export const GEMINI_GLOBAL_BUSY_SELECTORS = [
  ...GEMINI_STOP_SELECTORS,
  'mat-progress-bar',
];

export const GEMINI_LAST_RESPONSE_BUSY_SELECTORS = [
  'response-container.in-progress',
  '.in-progress',
  '.loading-indicator',
  '.thinking-indicator',
];

export const GEMINI_NOISE_ANCESTOR_SELECTOR = [
  'thinking-overlay',
  'model-thoughts',
  '.thoughts-container',
  '.thoughts-content',
  '.thinking-indicator',
  'tool-call-card',
  '.response-footer',
  '.response-container-footer',
  'message-actions',
  '.message-actions',
  '.feedback-buttons',
  'sources-list',
  'election-info-disclaimer',
  'finance-info-disclaimer',
  'permissions-reminder-banner',
  'sensitive-memories-banner',
  'gem-popover',
  'mat-menu',
  'thumb-up-button',
  'thumb-down-button',
  'regenerate-button',
  'copy-button',
  '.cdk-visually-hidden',
  '.visually-hidden',
  '.model-response-label-announcer',
  '.screen-reader-model-response-label',
  '.hotline-card-live-region',
].join(', ');

export const GEMINI_RESPONSE_SELECTORS = [
  'model-response',
  '[data-message-author-role="model"]',
  '.response-container',
];

export const GEMINI_RESPONSE_BODY_SELECTORS = [
  'message-content .markdown.markdown-main-panel',
  'structured-content-container.model-response-text message-content',
  'message-content',
  '.markdown',
  '.model-response-text',
  '.response-content',
];

export const GEMINI_MENTION_OPTION_SELECTORS = [
  '.at-mentions-menu-redesign-panel [role="menuitem"]',
  '.at-mentions-menu-redesign-panel [role="option"]',
  '.at-mentions-v2-panel [role="menuitem"]',
  '.at-mentions-v2-panel [role="option"]',
  '.at-mentions-v2-panel button',
  'mat-option',
  '.mat-mdc-option',
  '[role="option"]',
  '[role="menuitem"]',
  '.mention-item',
  '.extension-menu-item',
  'extensions-menu-item',
  'button.mat-mdc-menu-item',
];

export const GEMINI_MODEL_SWITCHER_SELECTORS = [
  '[data-test-id="bard-mode-menu-button"]',
  'bard-mode-switcher button',
  'button.input-area-switch',
  'button[aria-label*="model" i]',
  'button[aria-label*="mode" i]',
  'button[aria-label*="模型"]',
  'button[aria-label*="模式"]',
];

export const GEMINI_MODEL_OPTION_SELECTORS = [
  'gem-menu[data-test-id="gem-mode-menu"] gem-menu-item[role="menuitemradio"]',
  'gem-menu-item[role="menuitemradio"]',
  '[role="menuitemradio"]',
  '[role="menuitem"]',
  '[role="option"]',
  'button.mat-mdc-menu-item',
  'mat-option',
  '.mat-mdc-option',
];

const DOM_IS_VISIBLE_PREAMBLE = `
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };`;

const DOM_IS_INSIDE_EL_PREAMBLE = `
    const isInsideEl = (node, ancestor) => {
      if (!node || !ancestor) return false;
      let cur = node;
      while (cur) {
        if (cur === ancestor) return true;
        cur = cur.parentElement;
      }
      return false;
    };`;

const DOM_IS_BUSY_PREAMBLE = `
    const isPageBusy = (lastResp, checkLastResp = true) => {
      let busy = globalBusySels.some((sel) => isVisible(document.querySelector(sel)));
      if (!busy && checkLastResp && lastResp && typeof lastResp.querySelector === 'function') {
        busy = lastRespBusySels.some((sel) => isVisible(lastResp.querySelector(sel)));
      }
      return busy;
    };`;

const DOM_IS_NOISE_EL_PREAMBLE = `
    const isNoiseEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (
        tag === 'BUTTON' || tag === 'MAT-ICON' || tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' ||
        tag === 'GEM-ICON' || tag === 'GEM-ICON-BUTTON' || tag === 'MESSAGE-ACTIONS' ||
        tag === 'THINKING-OVERLAY' || tag === 'MODEL-THOUGHTS' || tag === 'TOOL-CALL-CARD' ||
        tag === 'SOURCES-LIST' || tag === 'GEM-POPOVER' || tag === 'MAT-MENU' ||
        tag === 'THUMB-UP-BUTTON' || tag === 'THUMB-DOWN-BUTTON' || tag === 'REGENERATE-BUTTON' || tag === 'COPY-BUTTON' ||
        tag === 'ELECTION-INFO-DISCLAIMER' || tag === 'FINANCE-INFO-DISCLAIMER' ||
        tag === 'PERMISSIONS-REMINDER-BANNER' || tag === 'SENSITIVE-MEMORIES-BANNER'
      ) return true;
      if (typeof el.getAttribute === 'function') {
        if (el.getAttribute('aria-hidden') === 'true') return true;
        if (el.getAttribute('role') === 'button') return true;
      }
      if (typeof el.matches === 'function') {
        try {
          if (el.matches('thinking-overlay, model-thoughts, tool-call-card, .tool-call-card, .thoughts-container, .thoughts-content, .thinking-indicator, .code-block-decoration, .copy-button, .sr-only, .cdk-visually-hidden, .visually-hidden, .model-response-label-announcer, .screen-reader-model-response-label, .hotline-card-live-region, .citation-chip, sup.citation, .response-footer, .response-container-footer, message-actions, .message-actions, .feedback-buttons, sources-list')) {
            return true;
          }
        } catch (_) {}
      }
      return false;
    };`;

const DOM_GET_RESP_ID_PREAMBLE = `
    const getRespId = (el) => {
      if (!el) return '';
      try {
        const conv = typeof el.closest === 'function' ? el.closest('.conversation-container[id]') : null;
        if (conv && conv.id) return String(conv.id);
      } catch (_) {}
      if (el.id) return String(el.id);
      if (typeof el.querySelector === 'function') {
        const mc = el.querySelector('message-content[id], [id^="model-response-message-content"]');
        if (mc && mc.id) return String(mc.id);
      }
      return '';
    };`;

const DOM_EXTRACT_CLEAN_TEXT_PREAMBLE = `
    const extractCleanText = (root) => {
      if (!root) return '';
      if (!root.childNodes || root.childNodes.length === 0) {
        return String(root.innerText || root.textContent || '').trim();
      }
      const walk = (node) => {
        if (!node) return '';
        if (node.nodeType === 3) return String(node.nodeValue || '');
        if (node.nodeType !== 1) return '';
        if (isNoiseEl(node)) return '';
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BR') return '\\n';
        if (tag === 'CODE-BLOCK' || tag === 'PRE') {
          let lang = '';
          if (tag === 'CODE-BLOCK' && typeof node.querySelector === 'function') {
            const deco = node.querySelector('.code-block-decoration span, .header span');
            const rawLang = deco ? String(deco.textContent || '').trim() : '';
            if (rawLang && rawLang.length <= 24 && !/copy|复制/i.test(rawLang)) lang = rawLang;
          }
          const codeEl = typeof node.querySelector === 'function' ? (node.querySelector('pre code') || node.querySelector('code') || node.querySelector('pre')) : null;
          const codeText = String((codeEl ? codeEl.textContent : node.textContent) || '').replace(/^\\n+|\\n+$/g, '');
          return '\\n\`\`\`' + lang + '\\n' + codeText + '\\n\`\`\`\\n';
        }
        if (tag === 'CODE') {
          const t = String(node.textContent || '');
          return t.includes('\`') ? t : ('\`' + t + '\`');
        }
        if (tag === 'HR') return '\\n---\\n\\n';
        if (tag === 'TABLE') {
          const rowEls = typeof node.querySelectorAll === 'function' ? Array.from(node.querySelectorAll('tr')) : [];
          if (rowEls.length > 0) {
            const mdRows = [];
            for (const tr of rowEls) {
              const cells = Array.from(tr.childNodes || [])
                .filter((c) => c && c.nodeType === 1 && (String(c.tagName || '').toUpperCase() === 'TH' || String(c.tagName || '').toUpperCase() === 'TD'))
                .map((c) => walk(c).replace(/\\s+/g, ' ').replace(/\\|/g, '\\\\|').trim());
              if (cells.length > 0) mdRows.push(cells);
            }
            if (mdRows.length > 0) {
              const colCount = Math.max(...mdRows.map((r) => r.length));
              const padRow = (r) => '| ' + Array.from({ length: colCount }, (_, i) => r[i] || '').join(' | ') + ' |';
              const lines = [
                padRow(mdRows[0]),
                '| ' + Array.from({ length: colCount }, () => '---').join(' | ') + ' |',
                ...mdRows.slice(1).map(padRow),
              ];
              return '\\n' + lines.join('\\n') + '\\n\\n';
            }
          }
        }
        const inner = Array.from(node.childNodes || []).map(walk).join('');
        if (tag === 'STRONG' || tag === 'B') {
          const t = inner.trim();
          return t ? ('**' + t + '**') : '';
        }
        if (tag === 'EM' || tag === 'I') {
          const t = inner.trim();
          return t ? ('*' + t + '*') : '';
        }
        if (tag === 'A' && typeof node.getAttribute === 'function') {
          const href = String(node.getAttribute('href') || '').trim();
          const label = inner.trim();
          if (href && /^https?:\\/\\//i.test(href) && label && label !== href) {
            return '[' + label + '](' + href + ')';
          }
          return label || href;
        }
        if (/^H[1-6]$/.test(tag)) {
          const level = Number(tag.slice(1)) || 1;
          return '\\n' + '#'.repeat(level) + ' ' + inner.trim() + '\\n\\n';
        }
        if (tag === 'LI') {
          const cleaned = inner.trim();
          if (!cleaned) return '';
          const parentTag = node.parentElement ? String(node.parentElement.tagName || '').toUpperCase() : '';
          if (parentTag === 'OL' && node.parentElement && node.parentElement.childNodes && typeof node.parentElement.childNodes.length === 'number') {
            let idx = 0;
            for (const sib of Array.from(node.parentElement.childNodes)) {
              if (sib && sib.nodeType === 1 && String(sib.tagName || '').toUpperCase() === 'LI') {
                idx += 1;
                if (sib === node) break;
              }
            }
            return (idx || 1) + '. ' + cleaned + '\\n';
          }
          return '- ' + cleaned + '\\n';
        }
        if (tag === 'BLOCKQUOTE') {
          const trimmed = inner.trim();
          if (!trimmed) return '';
          return trimmed.split('\\n').map((l) => (l.trim() ? ('> ' + l) : '>')).join('\\n') + '\\n\\n';
        }
        if (tag === 'P' || tag === 'DIV' || tag === 'UL' || tag === 'OL') {
          const trimmed = inner.trim();
          return trimmed ? (trimmed + '\\n\\n') : '';
        }
        return inner;
      };
      return walk(root).replace(/\\n{3,}/g, '\\n\\n').trim();
    };`;

const DOM_EXTRACT_BODY_PANELS_PREAMBLE = `
    const extractBodyPanels = (root, thoughtEl, hasStructured, { skipEmptyInnerText = false } = {}) => {
      let bodyEls = [];
      let text = '';
      for (const bsel of bodySels) {
        if (bsel === '.response-content' && hasStructured) continue;
        const candidates = Array.from(root.querySelectorAll ? root.querySelectorAll(bsel) : [root.querySelector(bsel)].filter(Boolean));
        const collectedEls = [];
        const collectedTexts = [];
        for (const candidate of candidates) {
          if (!candidate) continue;
          if (thoughtEl && isInsideEl(candidate, thoughtEl)) continue;
          if (collectedEls.some((prev) => isInsideEl(candidate, prev))) continue;
          if (typeof candidate.closest === 'function') {
            try {
              if (candidate.closest(noiseAncestorSel)) continue;
            } catch (_) {}
          }
          if (skipEmptyInnerText && typeof candidate.innerText === 'string' && !candidate.innerText.trim()) continue;
          const extracted = extractCleanText(candidate);
          if (extracted) {
            collectedEls.push(candidate);
            collectedTexts.push(extracted);
          }
        }
        if (collectedTexts.length > 0) {
          bodyEls = collectedEls;
          text = collectedTexts.join('\\n\\n');
          break;
        }
      }
      if (bodyEls.length === 0 && !hasStructured) {
        if (!skipEmptyInnerText || typeof root.innerText !== 'string' || root.innerText.trim()) {
          text = extractCleanText(root);
        }
      }
      return { bodyEl: bodyEls[0] || null, bodyEls, text };
    };`;

const DOM_DETECT_NEEDS_LOGIN_PREAMBLE = `
    const detectNeedsLogin = (inputFound) => {
      const hostLower = String((window.location && window.location.hostname) || '').toLowerCase();
      if (hostLower.includes('accounts.google.com')) return true;
      if (inputFound) return false;
      const signInSels = [
        'a[href*="accounts.google.com/ServiceLogin"]',
        'a[href*="accounts.google.com"]',
        'button[aria-label*="Sign in" i]',
        'button[aria-label*="登录"]',
        'a[aria-label*="Sign in" i]',
        'a[aria-label*="登录"]',
      ];
      if (signInSels.some((sel) => {
        const list = typeof document.querySelectorAll === 'function'
          ? Array.from(document.querySelectorAll(sel))
          : [document.querySelector(sel)].filter(Boolean);
        return list.some((el) => isVisible(el));
      })) {
        return true;
      }
      const actionEls = typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll('button, a'))
        : [];
      const signInTextRe = /^(?:sign\\s*in|log\\s*in|登录|立即登录|登入)$/i;
      return actionEls.some((el) => {
        if (!isVisible(el)) return false;
        const txt = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
        return Boolean(txt && txt.length <= 24 && signInTextRe.test(txt));
      });
    };`;

const DOM_PARSE_MODEL_ITEM_PREAMBLE = `
    const parseModelItemText = (lines) => {
      let label = (lines[0] || '').replace(/\\s+/g, ' ').trim();
      let description = lines.slice(1).join(' · ').replace(/\\s+/g, ' ').trim().slice(0, 140);
      if (lines.length === 2) {
        const l0 = lines[0].replace(/\\s+/g, ' ').trim();
        const l1 = lines[1].replace(/\\s+/g, ' ').trim();
        const l1IsModelToken = /^[A-Za-z][A-Za-z0-9.+-]*(?:\\s+[A-Za-z0-9.+-]+){0,2}$/.test(l1) && l1.length <= 24;
        const l0LooksLikeTagline = /[^\\x00-\\x7F]/.test(l0) || (l0.includes(' ') && !l1.includes(' '));
        if (l1IsModelToken && l0LooksLikeTagline) {
          label = l1;
          description = l0.slice(0, 140);
        }
      }
      return { label, description };
    };`;

export function buildReadConversationTurnsScript() {
  return `(() => {
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    const bodySels = ${JSON.stringify(GEMINI_RESPONSE_BODY_SELECTORS)};
    const noiseAncestorSel = ${JSON.stringify(GEMINI_NOISE_ANCESTOR_SELECTOR)};
    const userSels = ['user-query', '[data-message-author-role="user"]', '.user-query-container'];
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_IS_NOISE_EL_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}
    ${DOM_EXTRACT_BODY_PANELS_PREAMBLE}
    const extractPlain = (root) => {
      if (!root) return '';
      const walk = (node) => {
        if (!node) return '';
        if (node.nodeType === 3) return String(node.nodeValue || '');
        if (node.nodeType !== 1 || isNoiseEl(node)) return '';
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BR') return '\\n';
        const inner = Array.from(node.childNodes || []).map(walk).join('');
        if (tag === 'P' || tag === 'DIV' || tag === 'LI') {
          const t = inner.trim();
          return t ? (t + '\\n') : '';
        }
        return inner;
      };
      return walk(root).replace(/\\n{3,}/g, '\\n\\n').trim();
    };
    const extractPair = (uNode, rNode, idx, turnNode) => {
      const uEl = uNode && typeof uNode.querySelector === 'function'
        ? (uNode.querySelector('.query-text, .user-query-bubble-with-background') || uNode)
        : uNode;
      const userText = uEl ? extractPlain(uEl) : '';
      let assistantText = '';
      if (rNode) {
        const thoughtEl = typeof rNode.querySelector === 'function'
          ? rNode.querySelector('thinking-overlay, model-thoughts, .thoughts-container, .thoughts-content')
          : null;
        const hasStructured = Boolean(thoughtEl || (typeof rNode.querySelector === 'function' && rNode.querySelector('message-content, .markdown-main-panel')));
        const bodyRes = extractBodyPanels(rNode, thoughtEl, hasStructured, { skipEmptyInnerText: false });
        assistantText = bodyRes.text || '';
      }
      const containerId = getRespId(turnNode) || getRespId(rNode) || getRespId(uNode) || '';
      return (userText || assistantText) ? { index: idx, containerId, userText, assistantText } : null;
    };

    let respNodes = [];
    for (const sel of respSels) {
      const found = Array.from(document.querySelectorAll(sel));
      if (found.length > respNodes.length) respNodes = found;
    }
    const busy = isPageBusy(respNodes.length > 0 ? respNodes[respNodes.length - 1] : null, respNodes.length > 0);

    const turns = [];
    const containers = Array.from(document.querySelectorAll('.conversation-container'));
    if (containers.length > 0) {
      for (let i = 0; i < containers.length; i += 1) {
        const c = containers[i];
        const uNode = userSels.map((s) => c.querySelector(s)).find(Boolean) || null;
        const rNode = respSels.map((s) => c.querySelector(s)).find(Boolean) || null;
        const pair = extractPair(uNode, rNode, turns.length, c);
        if (pair) turns.push(pair);
      }
    } else {
      let userNodes = [];
      for (const sel of userSels) {
        const found = Array.from(document.querySelectorAll(sel));
        if (found.length > userNodes.length) userNodes = found;
      }
      const total = Math.max(userNodes.length, respNodes.length);
      for (let i = 0; i < total; i += 1) {
        const rNode = respNodes[i] || null;
        const uNode = userNodes[i] || null;
        const pair = extractPair(uNode, rNode, turns.length, rNode || uNode);
        if (pair) turns.push(pair);
      }
    }
    return { busy, href: window.location.href, title: document.title, turns };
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

export function buildReadyAndBaselineScript() {
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_DETECT_NEEDS_LOGIN_PREAMBLE}
    let inputFound = false;
    for (const sel of inputSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) { inputFound = true; break; }
      }
      if (inputFound) break;
    }
    let respNodes = [];
    for (const sel of respSels) {
      const found = Array.from(document.querySelectorAll(sel));
      if (found.length > respNodes.length) respNodes = found;
    }
    const responseCount = respNodes.length;
    const responseIds = respNodes.map(getRespId).filter(Boolean);
    const responseTextHeads = [];
    for (const r of respNodes) {
      const panel = typeof r.querySelector === 'function'
        ? (r.querySelector('message-content .markdown.markdown-main-panel, message-content, .markdown-main-panel') || r)
        : r;
      const raw = String((panel && (panel.innerText || panel.textContent)) || '').replace(/\\s+/g, ' ').trim();
      if (raw.length >= 16) responseTextHeads.push(raw.slice(0, 64));
    }
    const lastResp = respNodes.length > 0 ? respNodes[respNodes.length - 1] : null;
    const busy = isPageBusy(lastResp, Boolean(lastResp));
    const needsLogin = detectNeedsLogin(inputFound);
    return {
      ready: inputFound,
      readyState: document.readyState || 'complete',
      busy,
      responseCount,
      responseIds,
      responseTextHeads,
      needsLogin,
      href: window.location.href,
      title: document.title,
    };
  })()`;
}

export function buildFocusInputScript() {
  return `(() => {
    const inputSels = ${JSON.stringify(GEMINI_INPUT_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    let target = null;
    for (const sel of inputSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) { target = el; break; }
      }
      if (target) break;
    }
    if (!target) return { ok: false, error: 'Could not locate visible Gemini chat input box.' };
    target.scrollIntoView({ block: 'center' });
    target.focus();
    if (target.isContentEditable) {
      const hadDraft = Boolean((target.innerText || target.textContent || '').trim());
      const sel = window.getSelection();
      if (sel) {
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
    return { ok: true };
  })()`;
}

export function buildClickSendScript() {
  return `(() => {
    const sendSels = ${JSON.stringify(GEMINI_SEND_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    for (const sel of sendSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') {
          el.click();
          return { clicked: true, selector: sel };
        }
      }
    }
    return { clicked: false };
  })()`;
}

export function buildClickStopScript() {
  return `(() => {
    const stopSels = ${JSON.stringify(GEMINI_STOP_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    for (const sel of stopSels) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el)) {
          const btn = el.closest('button') || el;
          btn.click();
          return { clicked: true };
        }
      }
    }
    return { clicked: false };
  })()`;
}

export function buildReadResponseScript(baselineCount, baselineIds = [], baselineTextHeads = []) {
  return `(() => {
    const globalBusySels = ${JSON.stringify(GEMINI_GLOBAL_BUSY_SELECTORS)};
    const lastRespBusySels = ${JSON.stringify(GEMINI_LAST_RESPONSE_BUSY_SELECTORS)};
    const respSels = ${JSON.stringify(GEMINI_RESPONSE_SELECTORS)};
    const bodySels = ${JSON.stringify(GEMINI_RESPONSE_BODY_SELECTORS)};
    const noiseAncestorSel = ${JSON.stringify(GEMINI_NOISE_ANCESTOR_SELECTOR)};
    const baselineIdList = ${JSON.stringify(Array.isArray(baselineIds) ? baselineIds.filter(Boolean) : [])};
    const baselineIdSet = new Set(baselineIdList);
    const baselineHeadList = ${JSON.stringify(Array.isArray(baselineTextHeads) ? baselineTextHeads.filter((s) => typeof s === 'string' && s.length >= 16) : [])};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_IS_INSIDE_EL_PREAMBLE}
    ${DOM_IS_BUSY_PREAMBLE}
    ${DOM_IS_NOISE_EL_PREAMBLE}
    ${DOM_GET_RESP_ID_PREAMBLE}
    ${DOM_EXTRACT_CLEAN_TEXT_PREAMBLE}
    ${DOM_EXTRACT_BODY_PANELS_PREAMBLE}
    const extractThoughtsText = (thoughtRoot) => {
      if (!thoughtRoot) return '';
      const headerRe = /^(show thinking|hide thinking|thinking|thought process|显示思路|隐藏思路|思考过程|正在思考)$/i;
      const walkThought = (node) => {
        if (!node) return '';
        if (node.nodeType === 3) return String(node.nodeValue || '');
        if (node.nodeType !== 1) return '';
        const tag = String(node.tagName || '').toUpperCase();
        if (tag === 'BUTTON' || tag === 'MAT-ICON' || tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT') return '';
        if (typeof node.getAttribute === 'function' && (node.getAttribute('aria-hidden') === 'true' || node.getAttribute('role') === 'button')) return '';
        if (tag === 'BR') return '\\n';
        const inner = Array.from(node.childNodes || []).map(walkThought).join('');
        if (tag === 'P' || tag === 'DIV' || tag === 'LI') {
          const t = inner.trim();
          return t ? (t + '\\n') : '';
        }
        return inner;
      };
      const raw = walkThought(thoughtRoot).replace(/\\n{3,}/g, '\\n\\n').trim();
      if (!raw) return '';
      const lines = raw.split(/\\r?\\n/).map((s) => s.trim()).filter((l) => l && !headerRe.test(l));
      return lines.join('\\n').trim();
    };

    let nodes = [];
    for (const sel of respSels) {
      const found = Array.from(document.querySelectorAll(sel));
      if (found.length > nodes.length) nodes = found;
    }
    const count = nodes.length;
    const lastNodeCandidate = nodes.length > 0 ? nodes[nodes.length - 1] : null;
    const lastId = getRespId(lastNodeCandidate);
    const hasNew = (baselineIdSet.size > 0 && lastId)
      ? !baselineIdSet.has(lastId)
      : (count > ${Number(baselineCount) || 0});
    const busy = isPageBusy(lastNodeCandidate, Boolean(hasNew && lastNodeCandidate));
    let text = '';
    let thoughts = '';
    if (hasNew && nodes.length > 0) {
      const last = nodes[nodes.length - 1];
      const thoughtEl = typeof last.querySelector === 'function'
        ? last.querySelector('thinking-overlay, model-thoughts, .thoughts-container, .thoughts-content')
        : null;
      if (thoughtEl) {
        thoughts = extractThoughtsText(thoughtEl);
      }
      const hasStructuredContainer = Boolean(
        thoughtEl ||
        (typeof last.querySelector === 'function' && last.querySelector('message-content, .markdown-main-panel'))
      );
      const bodyRes = extractBodyPanels(last, thoughtEl, hasStructuredContainer, { skipEmptyInnerText: true });
      text = bodyRes.text || '';
      if (text && thoughts && text === thoughts) {
        text = '';
      }
      // Reject recycled historical response text that matches any prior turn's head fingerprint
      if (text && baselineHeadList.length > 0) {
        const normHead = text.replace(/\\s+/g, ' ').trim().slice(0, 64);
        if (normHead.length >= 16 && baselineHeadList.some((h) => normHead.startsWith(h) || h.startsWith(normHead))) {
          text = '';
        }
      }
    }
    let pageError = '';
    if (!text && !busy) {
      const errSels = ['[role="alert"]', '.error-message', 'mat-snack-bar-container', '.snackbar-message'];
      for (const esel of errSels) {
        const el = document.querySelector(esel);
        if (isVisible(el)) {
          const msg = String(el.innerText || el.textContent || '').trim();
          if (msg && /something went wrong|error|limit|try again|unavailable|出了点问题|错误|上限|请重试|无法/i.test(msg)) {
            pageError = msg.slice(0, 240);
            break;
          }
        }
      }
    }
    return { count, hasNew, containerId: lastId, text, thoughts, busy, pageError, href: window.location.href, title: document.title };
  })()`;
}

export function buildClickMentionOptionScript(mentionName) {
  const target = String(mentionName || '').trim().replace(/^@+/, '');
  return `(() => {
    const targetLower = ${JSON.stringify(target.toLowerCase())};
    if (!targetLower) return { selected: false };
    const sels = ${JSON.stringify(GEMINI_MENTION_OPTION_SELECTORS)};
    const excludedAncestors = 'side-navigation-v2, bard-sidenav-container, nav, rich-textarea, model-response';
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
    const activeSels = searchRoot === popupRoot
      ? ['[role="menuitem"]', '[role="option"]', 'button', 'mat-option', '.mat-mdc-option', '.mention-item']
      : sels;
    for (const sel of activeSels) {
      for (const el of searchRoot.querySelectorAll(sel)) {
        if (!isVisible(el) || isExcluded(el)) continue;
        const txt = String(el.innerText || el.textContent || '').trim();
        if (!txt) continue;
        const lower = txt.toLowerCase();
        if (lower === targetLower || lower === ('@' + targetLower) || lower.includes(targetLower)) {
          candidates.push({ el, txt, exact: lower === targetLower || lower === ('@' + targetLower), len: txt.length });
        }
      }
    }
    if (candidates.length === 0) return { selected: false };
    candidates.sort((a, b) => (a.exact !== b.exact ? (a.exact ? -1 : 1) : a.len - b.len));
    const best = candidates[0];
    best.el.click();
    return { selected: true, text: best.txt };
  })()`;
}

export function buildOpenModelMenuScript() {
  return `(() => {
    const sels = ${JSON.stringify(GEMINI_MODEL_SWITCHER_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const raw = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
        const firstLine = raw.split(/\\r?\\n/).map((s) => s.trim()).find(Boolean) || raw;
        el.click();
        return { found: true, openedMenu: true, currentText: firstLine };
      }
    }
    return { found: false, openedMenu: false };
  })()`;
}

export function buildReadModelMenuOptionsScript() {
  return `(() => {
    const sels = ${JSON.stringify(GEMINI_MODEL_OPTION_SELECTORS)};
    const ignoreRe = /^(upgrade|learn more|manage|settings|help|feedback|thinking level|升级|了解更多|设置|帮助|反馈|思考等级)$/i;
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_PARSE_MODEL_ITEM_PREAMBLE}
    const modeMenu = typeof document.querySelector === 'function'
      ? document.querySelector('gem-menu[data-test-id="gem-mode-menu"]')
      : null;
    const elements = (modeMenu && isVisible(modeMenu))
      ? Array.from(modeMenu.querySelectorAll('gem-menu-item[role="menuitemradio"], [role="menuitemradio"]'))
      : (() => {
          const out = [];
          for (const sel of sels) {
            for (const el of document.querySelectorAll(sel)) out.push(el);
          }
          return out;
        })();
    const seen = new Set();
    const options = [];
    for (const el of elements) {
      if (!isVisible(el)) continue;
      const modeId = typeof el.getAttribute === 'function' ? String(el.getAttribute('data-mode-id') || '').trim() : '';
      const itemVal = typeof el.getAttribute === 'function' ? String(el.getAttribute('value') || '').trim() : '';
      const ariaDisabled = typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true';
      if (ariaDisabled || el.disabled) continue;
      if (/^upsell_/i.test(modeId) || itemVal === 'thinking_level') continue;
      const raw = String(el.innerText || el.textContent || '').trim();
      if (!raw) continue;
      const lines = raw.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length === 0) continue;
      const { label, description } = parseModelItemText(lines);
      if (!label || label.length > 60 || ignoreRe.test(label)) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const ariaChecked = typeof el.getAttribute === 'function' && (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true');
      const classSelected = Boolean(el.classList && (el.classList.contains('selected') || el.classList.contains('mdc-list-item--selected') || el.classList.contains('mat-mdc-option-active')));
      const hasCheckIcon = Boolean(typeof el.querySelector === 'function' && el.querySelector('mat-icon[fonticon="check"], mat-icon[data-mat-icon-name="check"], .check-icon'));
      options.push({
        label,
        description,
        selected: Boolean(ariaChecked || classSelected || hasCheckIcon),
        ...(modeId ? { modeId } : {}),
      });
    }
    return { options };
  })()`;
}

export function buildDetectModelSwitcherScript(targetLabel) {
  const cleanTarget = String(targetLabel || '').replace(/\s+/g, ' ').trim();
  return `(() => {
    const targetLower = ${JSON.stringify(cleanTarget.toLowerCase())};
    if (!targetLower) return { found: false, alreadySelected: false };
    const sels = ${JSON.stringify(GEMINI_MODEL_SWITCHER_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const raw = String(el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
        const firstLine = (raw.split(/\\r?\\n/).map((s) => s.trim()).find(Boolean) || raw).replace(/\\s+/g, ' ').trim();
        const firstLower = firstLine.toLowerCase();
        const rawLower = raw.replace(/\\s+/g, ' ').trim().toLowerCase();
        const alreadySelected = firstLower === targetLower || rawLower === targetLower;
        if (alreadySelected) {
          return { found: true, alreadySelected: true, currentText: firstLine };
        }
        el.click();
        return { found: true, alreadySelected: false, openedMenu: true, currentText: firstLine };
      }
    }
    return { found: false, alreadySelected: false };
  })()`;
}

export function buildClickModelOptionScript(targetLabel, targetModeId = '') {
  const cleanTarget = String(targetLabel || '').replace(/\s+/g, ' ').trim();
  const cleanModeId = String(targetModeId || '').trim();
  return `(() => {
    const targetLower = ${JSON.stringify(cleanTarget.toLowerCase())};
    const targetModeId = ${JSON.stringify(cleanModeId)};
    if (!targetLower) return { selected: false };
    const sels = ${JSON.stringify(GEMINI_MODEL_OPTION_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    ${DOM_PARSE_MODEL_ITEM_PREAMBLE}
    if (targetModeId && !/^upsell_/i.test(targetModeId)) {
      const escapedModeId = (typeof CSS !== 'undefined' && typeof CSS.escape === 'function')
        ? CSS.escape(targetModeId)
        : targetModeId.replace(/([\\\\"\\[\\]'=])/g, '\\\\$1');
      const byId = typeof document.querySelector === 'function'
        ? document.querySelector('[data-mode-id="' + escapedModeId + '"]')
        : null;
      if (byId && isVisible(byId)) {
        byId.click();
        return { selected: true, text: ${JSON.stringify(cleanTarget)}, modeId: targetModeId };
      }
    }
    const modeMenu = typeof document.querySelector === 'function'
      ? document.querySelector('gem-menu[data-test-id="gem-mode-menu"]')
      : null;
    const elements = (modeMenu && isVisible(modeMenu))
      ? Array.from(modeMenu.querySelectorAll('gem-menu-item[role="menuitemradio"], [role="menuitemradio"]'))
      : (() => {
          const out = [];
          for (const sel of sels) {
            for (const el of document.querySelectorAll(sel)) out.push(el);
          }
          return out;
        })();
    const matches = [];
    for (const el of elements) {
      if (!isVisible(el)) continue;
      const modeId = typeof el.getAttribute === 'function' ? String(el.getAttribute('data-mode-id') || '').trim() : '';
      const itemVal = typeof el.getAttribute === 'function' ? String(el.getAttribute('value') || '').trim() : '';
      if (/^upsell_/i.test(modeId) || itemVal === 'thinking_level') continue;
      const txt = String(el.innerText || el.textContent || '').trim();
      if (!txt) continue;
      const lines = txt.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
      const parsedLabel = parseModelItemText(lines).label || txt;
      const labelLower = parsedLabel.toLowerCase();
      const fullLower = txt.replace(/\\s+/g, ' ').trim().toLowerCase();
      let score = -1;
      if (labelLower === targetLower) score = 0;
      else if (fullLower === targetLower) score = 1;
      else if (labelLower.includes(targetLower)) score = 2;
      else if (fullLower.includes(targetLower)) score = 3;
      if (score >= 0) {
        matches.push({ el, txt: parsedLabel, modeId, score, len: parsedLabel.length });
      }
    }
    if (matches.length === 0) return { selected: false };
    matches.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.len - b.len));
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
export function buildFindImageFileInputScript() {
  return `(() => {
    const inputs = Array.from(document.querySelectorAll('input[type="file"]'));
    if (inputs.length === 0) return null;
    const imageSpecific = inputs.find((el) => /image/i.test(String(el.getAttribute('accept') || el.accept || '')));
    if (imageSpecific) return imageSpecific;
    const inUploader = inputs.find((el) => el.closest && el.closest('uploader, images-files-uploader'));
    return inUploader || inputs[0];
  })()`;
}

/**
 * Inspect composer upload preview state after calling `DOM.setFileInputFiles`.
 */
export function buildCheckUploadReadyScript(prevPreviewCount = 0) {
  return `(() => {
    const sendSels = ${JSON.stringify(GEMINI_SEND_SELECTORS)};
    ${DOM_IS_VISIBLE_PREAMBLE}
    const previewSels = [
      'uploader-file-preview',
      'file-preview',
      '.file-preview',
      '.file-preview-container',
      'uploader img[src^="blob:"]',
      'uploader img[src^="data:"]',
      'images-files-uploader img[src^="blob:"]',
      'images-files-uploader img[src^="data:"]',
      '[data-test-id*="file-preview"]',
    ];
    let previewCount = 0;
    for (const sel of previewSels) {
      previewCount = Math.max(previewCount, document.querySelectorAll(sel).length);
    }
    const uploadingSels = [
      'uploader mat-progress-spinner',
      'uploader mat-progress-bar',
      'images-files-uploader mat-progress-spinner',
      'images-files-uploader mat-progress-bar',
      '.upload-progress',
    ];
    const uploading = uploadingSels.some((sel) => isVisible(document.querySelector(sel)));
    const sendReady = sendSels.some((sel) => {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true') return true;
      }
      return false;
    });
    return {
      previewCount,
      uploading,
      sendReady,
      ready: !uploading && (previewCount > ${Number(prevPreviewCount) || 0} || sendReady),
    };
  })()`;
}
