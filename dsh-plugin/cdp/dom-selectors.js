// Isolated Gemini Web DOM selectors, attachment recognition rules, canonical URL helpers,
// and composable browser-side Runtime.evaluate helper preambles.
// Business/orchestration logic lives in dom-scripts.js and composer.js.
import { extractGeminiChatId } from '../chat-identity.js';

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
  'elicitations',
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

export const GEMINI_USER_SELECTORS = [
  'user-query',
  '[data-message-author-role="user"]',
  '.user-query-container',
];

export const GEMINI_USER_TEXT_SELECTORS = [
  '.query-text',
  '.user-query-bubble-with-background',
];

export const GEMINI_CONVERSATION_CONTAINER_SELECTORS = [
  '.conversation-container',
];

export const GEMINI_THOUGHT_SELECTORS = [
  'thinking-overlay',
  'model-thoughts',
  '.thoughts-container',
  '.thoughts-content',
];

export const GEMINI_UPLOAD_PREVIEW_SELECTORS = [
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

export const GEMINI_COMPOSER_ATTACHMENT_SELECTORS = [
  ...GEMINI_UPLOAD_PREVIEW_SELECTORS,
  '.uploaded-file',
  '.file-chip',
  '.attachment-preview',
  '[data-test-id*="attachment"]',
  '[data-test-id*="uploaded-file"]',
];

export const GEMINI_USER_ATTACHMENT_SELECTORS = [
  'user-query-file-preview',
  'uploader-file-preview',
  'file-preview',
  '.file-preview',
  '.file-preview-container',
  '.attachment-preview',
  '.query-attachment',
  '.uploaded-file',
  '.file-chip',
  '[data-test-id*="file-preview"]',
  '[data-test-id*="attachment"]',
  '[data-test-id*="uploaded-file"]',
  'a[download]',
  'img',
];

export const GEMINI_ASSISTANT_ATTACHMENT_SELECTORS = [
  'generated-image img',
  'single-image img',
  'file-preview',
  '.file-preview',
  '.attachment-preview',
  '[data-test-id*="file-preview"]',
  'a[download]',
  'img',
];

export const GEMINI_UPLOADING_SELECTORS = [
  'uploader mat-progress-spinner',
  'uploader mat-progress-bar',
  'images-files-uploader mat-progress-spinner',
  'images-files-uploader mat-progress-bar',
  '.upload-progress',
];

export const GEMINI_EXCLUDED_COMPOSER_ANCESTORS = [
  'model-response',
  'user-query',
  '.conversation-container',
  'message-content',
  'bard-sidenav',
  '[role="navigation"]',
  '[data-message-author-role]',
  'nav',
].join(', ');

export const GEMINI_EXCLUDED_MENTION_ANCESTORS = 'bard-sidenav, [role="navigation"], nav, rich-textarea, model-response, user-query';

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
  'button.mat-mdc-menu-item[role="menuitemradio"]',
  '[data-mode-id][role="menuitemradio"]',
  'bard-mode-switcher [role="option"]',
  '[data-test-id="bard-mode-menu"] [role="menuitemradio"]',
];

// Gemini uses the same radio role for models and the nested thinking levels.
// The stable DSH ids also match the English labels after case folding.
export const GEMINI_THINKING_LEVELS = [
  { id: 'low', name: '低', description: '快速、高效' },
  { id: 'medium', name: '中', description: '深度适中' },
  { id: 'high', name: '高', description: '超级详尽' },
];

export const DOM_THINKING_LEVEL_PREAMBLE = `
    const thinkingLevels = ${JSON.stringify(GEMINI_THINKING_LEVELS)};
    const effortId = (label) => {
      const key = String(label || '').trim().toLowerCase();
      return thinkingLevels.find(({ id, name }) => key === id || key === name)?.id || '';
    };`;

export const GEMINI_PAGE_ERROR_SELECTORS = [
  '[role="alert"]',
  '.error-message',
  'mat-snack-bar-container',
  '.snackbar-message',
];

export const GEMINI_SIGN_IN_SELECTORS = [
  'a[href*="accounts.google.com/ServiceLogin"]',
  'a[href*="accounts.google.com"]',
  'button[aria-label*="Sign in" i]',
  'button[aria-label*="登录"]',
  'a[aria-label*="Sign in" i]',
  'a[aria-label*="登录"]',
];

export const DOM_IS_VISIBLE_PREAMBLE = `
    const isVisible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
    };`;

export const DOM_IS_INSIDE_EL_PREAMBLE = `
    const isInsideEl = (node, ancestor) => {
      if (!node || !ancestor) return false;
      let cur = node;
      while (cur) {
        if (cur === ancestor) return true;
        cur = cur.parentElement;
      }
      return false;
    };`;

export const DOM_IS_BUSY_PREAMBLE = `
    const isPageBusy = (lastResp, checkLastResp = true) => {
      let busy = globalBusySels.some((sel) => isVisible(document.querySelector(sel)));
      if (!busy && checkLastResp && lastResp && typeof lastResp.querySelector === 'function') {
        busy = lastRespBusySels.some((sel) => isVisible(lastResp.querySelector(sel)));
      }
      return busy;
    };`;

export const DOM_IS_NOISE_EL_PREAMBLE = `
    const isNoiseEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (
        tag === 'BUTTON' || tag === 'MAT-ICON' || tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' ||
        tag === 'GEM-ICON' || tag === 'GEM-ICON-BUTTON' || tag === 'MESSAGE-ACTIONS' ||
        tag === 'THINKING-OVERLAY' || tag === 'MODEL-THOUGHTS' || tag === 'TOOL-CALL-CARD' ||
        tag === 'ELICITATIONS' ||
        tag === 'SOURCES-LIST' || tag === 'GEM-POPOVER' || tag === 'MAT-MENU' ||
        tag === 'THUMB-UP-BUTTON' || tag === 'THUMB-DOWN-BUTTON' || tag === 'REGENERATE-BUTTON' || tag === 'COPY-BUTTON' ||
        tag === 'ELECTION-INFO-DISCLAIMER' || tag === 'FINANCE-INFO-DISCLAIMER' ||
        tag === 'PERMISSIONS-REMINDER-BANNER' || tag === 'SENSITIVE-MEMORIES-BANNER'
      ) return true;
      if (typeof el.getAttribute === 'function') {
        if (el.getAttribute('aria-hidden') === 'true') {
          // Some visible query paragraphs carry aria-hidden while the accessible
          // copy lives in a screen-reader label. Only hidden elements are noise.
          let visiblyRendered = false;
          try { visiblyRendered = typeof isVisible === 'function' && isVisible(el); } catch (_) {}
          if (!visiblyRendered) return true;
        }
        if (el.getAttribute('role') === 'button') return true;
      }
      if (typeof el.matches === 'function') {
        try {
          if (el.matches('thinking-overlay, model-thoughts, tool-call-card, .tool-call-card, elicitations, .thoughts-container, .thoughts-content, .thinking-indicator, .code-block-decoration, .copy-button, .sr-only, .cdk-visually-hidden, .visually-hidden, .model-response-label-announcer, .screen-reader-model-response-label, .hotline-card-live-region, .citation-chip, sup.citation, .response-footer, .response-container-footer, message-actions, .message-actions, .feedback-buttons, sources-list')) {
            return true;
          }
        } catch (_) {}
      }
      return false;
    };`;

export const DOM_GET_RESP_ID_PREAMBLE = `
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

export const DOM_GET_USER_ID_PREAMBLE = `
    const getUserId = (el) => {
      if (!el) return '';
      try {
        const conv = typeof el.closest === 'function' ? el.closest('.conversation-container[id]') : null;
        if (conv && conv.id) return String(conv.id);
      } catch (_) {}
      if (typeof el.closest === 'function') {
        try {
          const turn = el.closest('[data-turn-id], [data-message-id], [data-test-id^="conversation-turn"]');
          if (turn && typeof turn.getAttribute === 'function') {
            const turnAttr = String(turn.getAttribute('data-turn-id') || turn.getAttribute('data-message-id') || turn.getAttribute('id') || '').trim();
            if (turnAttr) return turnAttr;
          }
        } catch (_) {}
      }
      if (el.id) return String(el.id);
      if (typeof el.getAttribute === 'function') {
        const attrId = String(el.getAttribute('data-turn-id') || el.getAttribute('data-message-id') || '').trim();
        if (attrId) return attrId;
      }
      if (typeof el.querySelector === 'function') {
        const inner = el.querySelector('[id^="user-query-content"], [id^="user-query"], .query-text[id]');
        if (inner && inner.id) return String(inner.id);
      }
      return '';
    };`;

export const DOM_EXTRACT_CHAT_ID_PREAMBLE = `const extractGeminiChatIdInPage = ${extractGeminiChatId};`;

export const DOM_COMPARE_DOC_ORDER_PREAMBLE = `
    const buildDocOrderMap = () => {
      if (typeof document.documentElement?.compareDocumentPosition === 'function') return null;
      const map = new Map();
      let idx = 0;
      const visit = (node) => {
        if (!node || map.has(node)) return;
        map.set(node, idx);
        idx += 1;
        const kids = node.childNodes;
        if (kids && kids.length) {
          for (let i = 0; i < kids.length; i += 1) visit(kids[i]);
        }
      };
      if (typeof document !== 'undefined') {
        visit(document.documentElement || document.body || document);
      }
      return map;
    };
    const compareDocOrder = (a, b, orderMap) => {
      if (!a || !b || a === b) return 0;
      if (typeof a.compareDocumentPosition === 'function') {
        try {
          const pos = a.compareDocumentPosition(b);
          if (pos & 4) return -1;
          if (pos & 2) return 1;
        } catch (_) {}
      }
      if (orderMap && orderMap.has(a) && orderMap.has(b)) {
        return orderMap.get(a) - orderMap.get(b);
      }
      return 0;
    };`;

export const DOM_SELECT_ROLE_NODES_PREAMBLE = `
    const selectRoleNodes = (root, sels) => {
      if (!root || typeof root.querySelectorAll !== 'function') return [];
      // Selectors are ordered from the semantic role element to generic
      // fallbacks. Use the first one that matches; never prefer a later,
      // more permissive selector merely because it also matches nested
      // containers (e.g. .user-query-container appears three times inside
      // every <user-query> on current Gemini pages).
      for (const sel of sels) {
        let found = [];
        try {
          found = Array.from(root.querySelectorAll(sel));
        } catch (_) {
          found = [];
        }
        if (found.length > 0) return dedupeOuterNodes(found);
      }
      return [];
    };
    const dedupeOuterNodes = (nodes) => {
      const uniq = [];
      for (const n of nodes) {
        if (!n || uniq.includes(n)) continue;
        if (uniq.some((prev) => isInsideEl(n, prev))) continue;
        for (let i = uniq.length - 1; i >= 0; i -= 1) {
          if (isInsideEl(uniq[i], n)) uniq.splice(i, 1);
        }
        uniq.push(n);
      }
      return uniq;
    };`;

export const DOM_EXTRACT_THOUGHTS_PREAMBLE = `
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
    };`;

export const DOM_NORM_FINGERPRINT_PREAMBLE = `
    const storedFingerprintRe = /^[\\s\\S]{80}::[0-9a-f]{16}\\.[0-9a-z]+$/;
    const stableFingerprintHash = (s) => {
      let h1 = 2166136261 >>> 0;
      let h2 = 3735928559 >>> 0;
      for (let i = 0; i < s.length; i += 1) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
        h2 = Math.imul(h2 ^ c, 2246822519) >>> 0;
      }
      return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0') + '.' + s.length.toString(36);
    };
    const normalizeFingerprint = (raw) => {
      const rawStr = String(raw || '');
      // Stored heads are already normalized fingerprints; stay idempotent.
      if (storedFingerprintRe.test(rawStr)) return rawStr;
      const norm = rawStr
        .replace(/\`\`\`[a-z0-9_-]*\\s*/gi, ' ')
        .replace(/[\`*_~#>|]/g, '')
        .replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, '$1')
        .replace(/(?:^|\\n)\\s*(?:[-*+]|\\d+\\.)\\s+/g, ' ')
        .replace(/\\s+/g, ' ')
        .trim();
      if (!norm) return '';
      // Full-text-derived suffix prevents two different long replies sharing
      // the same first 80 normalized characters from being treated as equal.
      if (norm.length <= 80) return norm;
      return norm.slice(0, 80) + '::' + stableFingerprintHash(norm);
    };
    const matchesBaselineFingerprint = (text, baselineList) => {
      const norm = normalizeFingerprint(text);
      if (!norm || !Array.isArray(baselineList) || baselineList.length === 0) return false;
      for (const h of baselineList) {
        const nh = normalizeFingerprint(h);
        if (!nh) continue;
        if (norm === nh) return true;
        if (norm.includes('::') || nh.includes('::')) continue;
        if (norm.length >= 12 && nh.length >= 12 && (norm.startsWith(nh) || nh.startsWith(norm))) {
          return true;
        }
      }
      return false;
    };
    const isExactShortBaselineMatch = (text, baselineList, maxLen = 24) => {
      const norm = normalizeFingerprint(text);
      if (!norm || norm.length > maxLen || !Array.isArray(baselineList) || baselineList.length === 0) return false;
      for (const h of baselineList) {
        const nh = normalizeFingerprint(h);
        if (!nh) continue;
        if (norm === nh) return true;
      }
      return false;
    };`;

export const DOM_EXTRACT_ATTACHMENTS_PREAMBLE = `
    const cleanAttachmentLabel = (raw) => {
      const s = String(raw || '').replace(/\\s+/g, ' ').trim();
      if (!s) return '';
      if (/^(remove|delete|close|cancel|preview|open|download|移除|删除|关闭|取消|预览|打开|下载)$/i.test(s)) return '';
      return s.slice(0, 120);
    };
    const isGenericImageLabel = (label) => /^(image|img|photo|picture|uploaded image|preview image|generated image|图片|图像|照片|已上传的图片)$/i.test(String(label || '').trim());
    const isAvatarOrTinyIcon = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (typeof el.closest === 'function') {
        try {
          if (el.closest('button, message-actions, .message-actions, .feedback-buttons, mat-icon, gem-icon, .user-avatar, [data-test-id*="avatar"]')) {
            return true;
          }
        } catch (_) {}
      }
      if (typeof el.matches === 'function') {
        try {
          if (el.matches('img.avatar, img.user-avatar, [data-test-id*="avatar"]')) return true;
        } catch (_) {}
      }
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'IMG') {
        if (typeof el.getAttribute === 'function') {
          const wAttr = Number(el.getAttribute('width'));
          const hAttr = Number(el.getAttribute('height'));
          if (wAttr > 0 && hAttr > 0 && wAttr <= 28 && hAttr <= 28) return true;
        }
        if (typeof el.getBoundingClientRect === 'function') {
          try {
            const r = el.getBoundingClientRect();
            if (r && r.width > 0 && r.height > 0 && r.width <= 28 && r.height <= 28) return true;
          } catch (_) {}
        }
      }
      return false;
    };
    const isAttachmentContainerEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = String(el.tagName || '').toUpperCase();
      if (tag === 'USER-QUERY-FILE-PREVIEW' || tag === 'UPLOADER-FILE-PREVIEW' || tag === 'FILE-PREVIEW') return true;
      if (typeof el.matches === 'function') {
        try {
          return el.matches('user-query-file-preview, uploader-file-preview, file-preview, .file-preview, .file-preview-container, .attachment-preview, .query-attachment, .uploaded-file, .file-chip, [data-test-id*="file-preview"], [data-test-id*="attachment"], [data-test-id*="uploaded-file"]');
        } catch (_) {}
      }
      return false;
    };
    const describeAttachmentEl = (el) => {
      // Gemini keeps collapsed, zero-height attachment placeholder containers
      // inside every user query. They are not attachments.
      if (!el || el.nodeType !== 1 || !isVisible(el)) return '';
      const tag = String(el.tagName || '').toUpperCase();
      const getAttr = (name) => (typeof el.getAttribute === 'function' ? String(el.getAttribute(name) || '').trim() : '');
      let label = cleanAttachmentLabel(
        getAttr('data-filename') ||
        getAttr('data-file-name') ||
        getAttr('download') ||
        getAttr('alt') ||
        getAttr('title') ||
        getAttr('aria-label') ||
        ''
      );
      if (!label && typeof el.querySelector === 'function') {
        const nameNode = el.querySelector('.file-name, .filename, .attachment-name, [data-test-id*="file-name"], [data-test-id*="filename"]');
        if (nameNode) label = cleanAttachmentLabel(nameNode.innerText || nameNode.textContent || '');
      }
      if (!label && tag !== 'IMG') {
        const rawTxt = cleanAttachmentLabel(el.innerText || el.textContent || '');
        if (rawTxt && rawTxt.length <= 80) label = rawTxt;
      }
      const isImgEl = tag === 'IMG';
      const hasNestedImg = !isImgEl && typeof el.querySelector === 'function' && Boolean(el.querySelector('img'));
      const isExplicitNonImgFile = /\\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|json|xml|ya?ml|txt|md|log|zip|tar|gz|7z|rar|py|js|mjs|ts|tsx|jsx|html|css|sql|sh|ps1)$/i.test(label);
      const looksLikeImgFile = /\\.(?:png|jpe?g|webp|gif|bmp|heic|svg)$/i.test(label) || /\\b(image|photo|picture|图片|图像|照片)\\b/i.test(getAttr('aria-label') + ' ' + getAttr('data-mime-type'));
      if (isImgEl || (!isExplicitNonImgFile && (hasNestedImg || looksLikeImgFile))) {
        if (label && !isGenericImageLabel(label)) return '[图片: ' + label + ']';
        return '[图片]';
      }
      if (label) return '[附件: ' + label + ']';
      return '[附件]';
    };
    const extractAttachments = (root, attSels, { excludeThought = false } = {}) => {
      if (!root || typeof root.querySelectorAll !== 'function' || !Array.isArray(attSels)) return [];
      const rawMatches = [];
      for (const sel of attSels) {
        let found = [];
        try { found = Array.from(root.querySelectorAll(sel)); } catch (_) { found = []; }
        for (const el of found) {
          if (!el || el.nodeType !== 1) continue;
          // A query carousel wraps every file in one .file-preview-container.
          // Its per-file custom elements can have zero size (display: contents)
          // while their individual preview children are visible.
          if (!isVisible(el) || el.querySelector?.('user-query-file-carousel, user-query-file-preview')) continue;
          if (isNoiseEl(el) || isAvatarOrTinyIcon(el)) continue;
          if (typeof el.closest === 'function') {
            try {
              if (el.closest(noiseAncestorSel)) continue;
              if (excludeThought && el.closest('thinking-overlay, model-thoughts, .thoughts-container, .thoughts-content')) continue;
            } catch (_) {}
          }
          if (!rawMatches.includes(el)) rawMatches.push(el);
        }
      }
      const outer = dedupeOuterNodes(rawMatches);
      const descriptions = [];
      for (const el of outer) {
        const desc = describeAttachmentEl(el);
        if (desc) descriptions.push(desc);
      }
      return descriptions;
    };`;

export const DOM_EXTRACT_CLEAN_TEXT_PREAMBLE = `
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

export const DOM_EXTRACT_PLAIN_PREAMBLE = `
    const extractPlain = (root, { skipAttachments = false } = {}) => {
      if (!root) return '';
      if (!root.childNodes || root.childNodes.length === 0) {
        if (skipAttachments && isAttachmentContainerEl(root)) return '';
        return String(root.innerText || root.textContent || '').trim();
      }
      const walk = (node) => {
        if (!node) return '';
        if (node.nodeType === 3) return String(node.nodeValue || '');
        if (node.nodeType !== 1 || isNoiseEl(node)) return '';
        if (skipAttachments && isAttachmentContainerEl(node)) return '';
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
    };`;

export const DOM_EXTRACT_USER_TEXT_PREAMBLE = `
    const extractUserParts = (uNode) => {
      if (!uNode) return { text: '', plain: '', attachmentCount: 0 };
      const uEl = typeof uNode.querySelector === 'function'
        ? (userTextSels.map((s) => uNode.querySelector(s)).find(Boolean) || uNode)
        : uNode;
      const attachments = typeof extractAttachments === 'function'
        ? extractAttachments(uNode, userAttachmentSels, { excludeThought: false })
        : [];
      const plain = extractPlain(uEl, { skipAttachments: attachments.length > 0 });
      const parts = [];
      if (plain) parts.push(plain);
      for (const att of attachments) {
        if (att) parts.push(att);
      }
      return { text: parts.join('\\n').trim(), plain, attachmentCount: attachments.length };
    };`;

export const DOM_EXTRACT_BODY_PANELS_PREAMBLE = `
    const extractBodyPanels = (root, thoughtEl, hasStructured, { skipEmptyInnerText = false } = {}) => {
      let bodyEls = [];
      let text = '';
      let skippedPanel = false;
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
          if (skipEmptyInnerText && typeof candidate.innerText === 'string' && !candidate.innerText.trim()) {
            skippedPanel = true;
            continue;
          }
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
        } else skippedPanel = true;
      }
      return { bodyEl: bodyEls[0] || null, bodyEls, text, skippedPanel };
    };`;

export const DOM_EXTRACT_ASSISTANT_CONTENT_PREAMBLE = `
    const extractAssistantContent = (root, { skipEmptyInnerText = false } = {}) => {
      if (!root) return { text: '', thoughts: '', bodyEl: null, bodyEls: [] };
      const thoughtEl = typeof root.querySelector === 'function'
        ? root.querySelector(thoughtSel)
        : null;
      const thoughts = thoughtEl ? extractThoughtsText(thoughtEl) : '';
      const hasStructured = Boolean(
        thoughtEl ||
        (typeof root.querySelector === 'function' && root.querySelector('message-content, .markdown-main-panel'))
      );
      const bodyRes = extractBodyPanels(root, thoughtEl, hasStructured, { skipEmptyInnerText });
      let text = bodyRes.text || '';
      if (text && thoughts && text === thoughts) {
        text = '';
      }
      text = withAttachments(root, text);
      return { text, thoughts, skippedPanel: bodyRes.skippedPanel };
    };`;

export const DOM_HISTORY_EDIT_PREAMBLE = `
    const historyEditing = () => {
      for (const sel of ['user-query', '[data-message-author-role="user"]', '.user-query-container']) {
        for (const el of document.querySelectorAll(sel + ' [contenteditable="true"], ' + sel + ' textarea')) {
          if (isVisible(el) && !el.classList?.contains('ql-clipboard')) return true;
        }
      }
      return false;
    };`;

// Resolve the editor, its uploads and its controls from the same form. In Gemini
// side-navigation-v2 and bard-sidenav-container wrap the entire app.
export const DOM_INSPECT_DRAFT_PREAMBLE = `
    ${DOM_HISTORY_EDIT_PREAMBLE}
    const normalizeComposerText = raw => String(raw || '').replace(/\\r\\n?/g, '\\n').replace(/\\u00a0/g, ' ');
    const findVisibleInput = () => {
      for (const sel of inputSels) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el) && !el.closest?.(excludedComposerAncestors)) return el;
        }
      }
      return null;
    };
    const composerScopeOf = target => target?.closest?.('fieldset, form')
      || target?.closest?.('input-area-v2, input-area, .text-input-field, .input-area, .composer') || document;
    const composerNodes = (target, selectors) => {
      const scope = composerScopeOf(target);
      const matched = [];
      for (const sel of selectors) {
        for (const el of scope.querySelectorAll(sel)) {
          if (!isVisible(el) || el.closest?.(excludedComposerAncestors)) continue;
          if (el.matches?.('button, input, [role="button"]') && !el.querySelector?.('img, .file-name')) continue;
          if (!matched.includes(el)) matched.push(el);
        }
      }
      return dedupeOuterNodes(matched);
    };
    // Quill renders real line breaks as adjacent paragraphs. innerText adds
    // paragraph spacing of its own and textContent discards the breaks.
    const composerBody = (target, chip) => {
      if (!target) return '';
      if (typeof target.value === 'string') return target.value;
      const walk = node => {
        if (node === chip || (chip && node.classList?.contains('inline-chip') && isInsideEl(chip, node))) return '';
        if (node.nodeType === 3) return node.nodeValue || '';
        if (node.tagName === 'BR') return node.parentElement?.childNodes?.length === 1 ? '' : '\\n';
        if (!node.childNodes?.length) return node.textContent || node.innerText || '';
        const children = Array.from(node.childNodes);
        const lines = node === target && children.every(n => n.tagName === 'P' || n.tagName === 'DIV');
        return children.map(walk).join(lines ? '\\n' : '');
      };
      return walk(target);
    };
    const inspectComposerDraft = (inputEl) => {
      const target = inputEl || findVisibleInput();
      const chips = Array.from(target?.querySelectorAll?.('[data-at-mention-chip]') || []);
      const chip = chips[0];
      const normalizedText = normalizeComposerText(composerBody(target, chip));
      const hasTextDraft = chips.length > 0 || normalizedText.replace(/[\\u200b\\ufeff]/g, '').trim().length > 0;
      const previews = composerNodes(target, composerAttachmentSels);
      const attachmentCount = previews.length;
      const hasAttachments = attachmentCount > 0;
      const editing = historyEditing();
      const uploadingSels = ${JSON.stringify(GEMINI_UPLOADING_SELECTORS)};
      const uploading = composerNodes(target, uploadingSels).length > 0;
      return {
        inputEl: target,
        inputFound: Boolean(target),
        editing, uploading, previews,
        chipCount: chips.length,
        chipLabel: String(chip?.getAttribute?.('data-doc-chip-title') || chip?.innerText || chip?.textContent || '').trim().replace(/^@/, ''),
        chipTool: String(chip?.getAttribute?.('data-mention-tool-name') || '').trim(),
        chipVisible: !!chip && isVisible(chip) && chip.getAttribute('data-at-mention-chip') !== 'false',
        normalizedText,
        hasTextDraft,
        attachmentCount,
        hasAttachments,
        hasDraft: editing || hasTextDraft || hasAttachments || uploading,
      };
    };`;

export const DOM_DETECT_NEEDS_LOGIN_PREAMBLE = `
    const detectNeedsLogin = (inputFound) => {
      const hostLower = String((window.location && window.location.hostname) || '').toLowerCase();
      if (hostLower.includes('accounts.google.com')) return true;
      if (inputFound) return false;
      const signInSels = ${JSON.stringify(GEMINI_SIGN_IN_SELECTORS)};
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

export const DOM_PARSE_MODEL_ITEM_PREAMBLE = `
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
