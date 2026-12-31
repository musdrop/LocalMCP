import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import {
  buildCheckPageChatIdScript,
  buildCheckUploadReadyScript,
  buildClickMentionOptionScript,
  buildClickModelOptionScript,
  buildClickSendScript,
  buildClickStopScript,
  buildDetectModelSwitcherScript,
  buildFindImageFileInputScript,
  buildFocusInputScript,
  buildReadConversationTurnsScript,
  buildReadModelMenuOptionsScript,
  buildReadResponseScript,
  buildReadyAndBaselineScript,
  buildThinkingLevelScript,
  buildVerifyComposerScript,
  buildWatchReplyScript,
  buildWatchTabScript,
  guardPickerPage,
} from '../dsh-plugin/cdp/dom-scripts.js';
import { syncModelPicker } from '../dsh-plugin/cdp/model-picker.js';
import { createHistoryPort, readReadyProbe } from '../dsh-plugin/cdp/history.js';
import { createGeminiBindingStore, createGeminiCdpLlmAdapter, GEMINI_CDP_PROVIDER_ID } from '../dsh-plugin/gemini-cdp-llm.js';
import { watchModelSelections } from '../dsh-plugin/host/model-selection.js';
import {
  insertAndSendToComposer,
  uploadImagesToComposer,
} from '../dsh-plugin/cdp/composer.js';
import { submitBoundPrompt } from '../dsh-plugin/llm/submit.js';
import { formatImageDeliveryManifest } from '../dsh-plugin/sync/envelope.js';
import {
  DOM_NORM_FINGERPRINT_PREAMBLE,
  GEMINI_COMPOSER_ATTACHMENT_SELECTORS,
  GEMINI_CONVERSATION_CONTAINER_SELECTORS,
  GEMINI_USER_ATTACHMENT_SELECTORS,
  GEMINI_USER_SELECTORS,
} from '../dsh-plugin/cdp/dom-selectors.js';

function textNode(value) {
  return { nodeType: 3, nodeValue: String(value), childNodes: [] };
}

function matchesSingleSelector(el, sel) {
  if (!el || el.nodeType !== 1) return false;
  const s = sel.trim();
  if (!s) return false;
  if (s === '*') return true;
  if (s.includes(' ')) {
    const parts = s.split(/\s+/).filter(Boolean);
    if (!matchesSingleSelector(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      while (cur && !matchesSingleSelector(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  }

  let rem = s;
  let negs = [];
  rem = rem.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    negs.push(inner.trim());
    return '';
  });

  const tagMatch = rem.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (String(el.tagName || '').toUpperCase() !== tagMatch[0].toUpperCase()) return false;
    rem = rem.slice(tagMatch[0].length);
  }

  const attrRe = /\[([a-zA-Z0-9_-]+)(?:([*^]?=)"([^"]*)"(?:\s+i)?)?\]/g;
  let am;
  while ((am = attrRe.exec(rem)) !== null) {
    const [, name, op, val] = am;
    const raw = el.getAttribute(name);
    if (op === undefined) {
      if (raw === null || raw === undefined) return false;
    } else if (raw === null || raw === undefined) {
      return false;
    } else {
      const ci = am[0].endsWith('i]');
      const lhs = ci ? String(raw).toLowerCase() : String(raw);
      const rhs = ci ? String(val).toLowerCase() : String(val);
      if (op === '=' && lhs !== rhs) return false;
      if (op === '*=' && !lhs.includes(rhs)) return false;
      if (op === '^=' && !lhs.startsWith(rhs)) return false;
    }
  }
  rem = rem.replace(attrRe, '');

  const idMatch = rem.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (String(el.id || '') !== idMatch[1]) return false;
    rem = rem.replace(idMatch[0], '');
  }

  const classRe = /\.([a-zA-Z0-9_-]+)/g;
  let cm;
  while ((cm = classRe.exec(rem)) !== null) {
    if (!el.classList.contains(cm[1])) return false;
  }

  for (const neg of negs) {
    if (matchesSingleSelector(el, neg)) return false;
  }
  return true;
}

function matchesSelectorList(el, selList) {
  return String(selList || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .some((part) => matchesSingleSelector(el, part));
}

function makeDomEnv(rootChildren = [], { href = 'https://gemini.google.com/app/chat1234', title = 'Gemini', activeElement = null } = {}) {
  const doc = {
    nodeType: 9,
    title,
    readyState: 'complete',
    activeElement,
    childNodes: [],
    documentElement: null,
    createRange() {
      return {
        selectNodeContents() {},
        collapse() {},
      };
    },
    execCommand() {
      if (doc.activeElement && doc.activeElement.isContentEditable) {
        doc.activeElement.textContent = '';
        doc.activeElement.innerText = '';
        doc.activeElement.childNodes = [];
      }
      return true;
    },
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        if (!node || node.nodeType !== 1) return;
        if (matchesSelectorList(node, sel)) out.push(node);
        for (const ch of node.childNodes || []) visit(ch);
      };
      for (const ch of doc.childNodes) visit(ch);
      return out;
    },
    querySelector(sel) {
      return doc.querySelectorAll(sel)[0] || null;
    },
  };

  function el(tag, { id = '', classes = [], attrs = {}, children = [], text = undefined, rect = { width: 120, height: 32 }, disabled = false } = {}) {
    const classSet = new Set(classes);
    const attrMap = { ...attrs };
    if (id) attrMap.id = id;
    let textOverride = text;

    const node = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      parentElement: null,
      childNodes: [],
      disabled,
      get id() {
        return attrMap.id || '';
      },
      get isContentEditable() {
        return attrMap.contenteditable === 'true';
      },
      get classList() {
        return {
          contains: (c) => classSet.has(c),
          add: (c) => classSet.add(c),
          remove: (c) => classSet.delete(c),
        };
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrMap, name) ? attrMap[name] : null;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(attrMap, name);
      },
      setAttribute(name, val) {
        attrMap[name] = String(val);
      },
      get textContent() {
        if (textOverride !== undefined) return textOverride;
        return node.childNodes.map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent)).join('');
      },
      set textContent(v) {
        textOverride = String(v);
        node.childNodes = v ? [textNode(v)] : [];
      },
      get innerText() {
        return node.textContent;
      },
      set innerText(v) {
        node.textContent = v;
      },
      appendChild(child) {
        if (child && child.nodeType === 1) child.parentElement = node;
        node.childNodes.push(child);
        return child;
      },
      getBoundingClientRect() {
        return rect;
      },
      matches(sel) {
        return matchesSelectorList(node, sel);
      },
      closest(sel) {
        let cur = node;
        while (cur) {
          if (cur.nodeType === 1 && matchesSelectorList(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const visit = (cur) => {
          if (!cur || cur.nodeType !== 1) return;
          if (cur !== node && matchesSelectorList(cur, sel)) out.push(cur);
          for (const ch of cur.childNodes || []) visit(ch);
        };
        for (const ch of node.childNodes) visit(ch);
        return out;
      },
      querySelector(sel) {
        return node.querySelectorAll(sel)[0] || null;
      },
      compareDocumentPosition(other) {
        const list = [];
        const visit = (n) => {
          if (!n) return;
          list.push(n);
          for (const ch of n.childNodes || []) visit(ch);
        };
        for (const ch of doc.childNodes) visit(ch);
        const iA = list.indexOf(node);
        const iB = list.indexOf(other);
        if (iA < 0 || iB < 0 || iA === iB) return 0;
        let bits = iA < iB ? 4 : 2;
        let p = other.parentElement;
        while (p) {
          if (p === node) { bits |= 16; break; }
          p = p.parentElement;
        }
        p = node.parentElement;
        while (p) {
          if (p === other) { bits |= 8; break; }
          p = p.parentElement;
        }
        return bits;
      },
      scrollIntoView() {},
      focus() {
        doc.activeElement = node;
      },
      dispatchEvent() {
        return true;
      },
      click() {
        if (typeof node.onClick === 'function') node.onClick();
      },
    };

    if (children.length > 0) {
      for (const ch of children) node.appendChild(ch);
    } else if (text !== undefined) {
      node.childNodes = [textNode(text)];
    }
    return node;
  }

  doc.childNodes = rootChildren;
  const win = {
    location: { href, hostname: new URL(href).hostname },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    getSelection: () => ({
      rangeCount: 1,
      removeAllRanges() {},
      addRange() {},
      getRangeAt: () => ({ collapse() {} }),
    }),
  };

  const run = (script) => vm.runInNewContext(script, {
    document: doc,
    window: win,
    performance: win.performance,
    Event: class Event { constructor(type) { this.type = type; } },
    URL,
    Map,
    Set,
  });

  return { doc, win, el, run, setHref(nextHref) { win.location.href = nextHref; win.location.hostname = new URL(nextHref).hostname; } };
}

test('dom-selectors exports isolated selector groups', () => {
  assert.ok(GEMINI_USER_SELECTORS.includes('user-query'));
  assert.ok(GEMINI_CONVERSATION_CONTAINER_SELECTORS.includes('.conversation-container'));
  assert.ok(GEMINI_COMPOSER_ATTACHMENT_SELECTORS.includes('uploader-file-preview'));
  assert.ok(GEMINI_USER_ATTACHMENT_SELECTORS.includes('user-query-file-preview'));
});

test('tab cleanup requires a background document and respects recent visibility, focus, menus and attachments', () => {
  const { doc, el, run, win } = makeDomEnv([], { href: 'https://gemini.google.com/app' });
  const input = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
  doc.childNodes = [input];
  const probe = () => run(buildReadyAndBaselineScript({ probe: true, forCleanup: true }));
  const entries = [];
  win.performance = { timeOrigin: 1234, now: () => 200000, getEntriesByType: () => entries };
  assert.equal(probe().background, false);
  Object.assign(doc, { hidden: true, visibilityState: 'hidden', hasFocus: () => true });
  assert.equal(probe().background, false);
  doc.hasFocus = () => false;
  assert.equal(probe().background, true);
  entries.push({ name: 'visible', startTime: 0 }, { name: 'hidden', startTime: 190000 });
  assert.equal(probe().background, false);
  entries.at(-1).startTime = 50000;
  assert.equal(probe().hiddenForMs, 150000);
  assert.equal(probe().background, true);
  doc.childNodes.push(el('gem-menu', { attrs: { 'data-test-id': 'gem-mode-menu' } }));
  assert.equal(probe().background, false);
  doc.childNodes = [input, el('uploader-file-preview')];
  assert.equal(probe().hasDraft, true);
  assert.equal(run(buildReadyAndBaselineScript({ probe: true })).background, undefined);
});

test('navigation observation is opt-in, survives detached reads and stops picker actions after a quick return', () => {
  const blank = 'https://gemini.google.com/app';
  const { win, run, setHref } = makeDomEnv([], { href: blank });
  const events = new EventTarget();
  const nav = new EventTarget();
  nav.currentEntry = { key: 'blank' };
  nav.entries = () => [nav.currentEntry];
  win.addEventListener = events.addEventListener.bind(events);
  win.removeEventListener = events.removeEventListener.bind(events);
  win.navigation = nav;
  win.performance = { timeOrigin: 1234 };
  const read = () => run(buildReadyAndBaselineScript({ probe: true, forCleanup: true }));
  const initial = read();
  assert.equal(initial.tabTaken, undefined);
  assert.equal(run(buildWatchTabScript({ ...initial, documentId: 1 })), false);
  assert.equal(read().tabTaken, undefined);
  assert.equal(run(buildWatchTabScript(initial)), true);
  assert.equal(run(buildWatchTabScript(initial)), true);
  const change = url => {
    setHref(url);
    nav.dispatchEvent(new Event('currententrychange'));
  };
  const chat = `${blank}/one-chat`;
  change(chat);
  change(`${chat}#section`);
  change(chat);
  const before = read();
  assert.equal(before.tabTaken, false, 'opening the first chat and moving inside it are allowed');
  const touch = guardPickerPage('++window.actions', before);
  win.actions = 0;
  assert.equal(run(touch), 1);
  change(`${blank}/another-chat`);
  change(chat);
  assert.equal(read().tabTaken, true);
  assert.equal(run(buildWatchTabScript(before)), false, 'a later observation cannot re-arm it');
  assert.equal(run(touch).code, 'CHAT_ID_MISMATCH');
  assert.equal(win.actions, 1);
});

test('buildReadConversationTurnsScript: container mode preserves gaps, rejects reversed pairing, and describes attachments', () => {
  const { doc, el, run } = makeDomEnv();

  // Turn 0: user text + named file attachment + nested preview img (must dedupe to one file placeholder) + reply
  const filePreview = el('user-query-file-preview', {
    attrs: { 'data-filename': 'spec.pdf' },
    children: [el('img', { attrs: { alt: 'spec thumbnail' }, rect: { width: 80, height: 80 } })],
  });
  const tinyIcon = el('img', { attrs: { alt: 'avatar', width: '20', height: '20' }, rect: { width: 20, height: 20 } });
  const bigImg = el('img', { attrs: { alt: 'architecture.png' }, rect: { width: 240, height: 180 } });
  const anonImg = el('img', { attrs: { alt: 'image' }, rect: { width: 200, height: 150 } });
  const u0 = el('user-query', {
    children: [
      el('div', { classes: ['query-text'], children: [textNode('Review these files')] }),
      filePreview,
      tinyIcon,
      bigImg,
      anonImg,
    ],
  });
  const r0 = el('model-response', {
    children: [el('message-content', { children: [el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode('Looks good.')] })] })],
  });
  const c0 = el('div', { id: 'conv-0', classes: ['conversation-container'], children: [u0, r0] });

  // Turn 1: user-only gap (missing model response)
  const u1 = el('user-query', { children: [el('div', { classes: ['query-text'], children: [textNode('Unanswered question')] })] });
  const c1 = el('div', { id: 'conv-1', classes: ['conversation-container'], children: [u1] });

  // Turn 2: identified empty container (both fields empty, must NOT be swallowed!)
  const c2 = el('div', { id: 'conv-2', classes: ['conversation-container'] });

  // Turn 3: model-only gap with generated image placeholder
  const r3 = el('model-response', {
    children: [el('generated-image', { children: [el('img', { attrs: { alt: 'generated chart' }, rect: { width: 400, height: 300 } })] })],
  });
  const c3 = el('div', { id: 'conv-3', classes: ['conversation-container'], children: [r3] });

  // Turn 4: malformed container where model-response appears BEFORE user-query -> must NOT pair backwards!
  const r4 = el('model-response', {
    children: [el('message-content', { children: [el('div', { classes: ['markdown'], children: [textNode('Stray earlier reply')] })] })],
  });
  const u4 = el('user-query', { children: [el('div', { classes: ['query-text'], children: [textNode('Trailing user query')] })] });
  const c4 = el('div', { id: 'conv-4', classes: ['conversation-container'], children: [r4, u4] });

  doc.childNodes = [c0, c1, c2, c3, c4];
  const snap = run(buildReadConversationTurnsScript());
  assert.equal(snap.turns.length, 6);

  assert.equal(snap.turns[0].containerId, 'conv-0');
  assert.equal(snap.turns[0].userId, 'conv-0');
  assert.equal(snap.turns[0].userText, 'Review these files\n[附件: spec.pdf]\n[图片: architecture.png]\n[图片]');
  assert.equal(snap.turns[0].assistantText, 'Looks good.');

  assert.equal(snap.turns[1].containerId, 'conv-1');
  assert.equal(snap.turns[1].userText, 'Unanswered question');
  assert.equal(snap.turns[1].assistantText, '');

  assert.equal(snap.turns[2].containerId, 'conv-2');
  assert.equal(snap.turns[2].userText, '');
  assert.equal(snap.turns[2].assistantText, '');

  assert.equal(snap.turns[3].containerId, 'conv-3');
  assert.equal(snap.turns[3].userText, '');
  assert.equal(snap.turns[3].assistantText, '[图片: generated chart]');

  assert.equal(snap.turns[4].containerId, 'conv-4');
  assert.equal(snap.turns[4].userText, '');
  assert.equal(snap.turns[4].assistantText, 'Stray earlier reply');

  assert.equal(snap.turns[5].containerId, 'conv-4');
  assert.equal(snap.turns[5].userText, 'Trailing user query');
  assert.equal(snap.turns[5].assistantText, '');
});

test('buildReadConversationTurnsScript: fallback mode pairs strictly by document order without shifting', () => {
  const { doc, el, run } = makeDomEnv();

  // Virtual-scroll truncated head: [R0, U1, R1, U2, U3, R3]
  const r0 = el('model-response', { id: 'r0', children: [el('div', { classes: ['markdown'], children: [textNode('Reply 0')] })] });
  const u1 = el('user-query', { id: 'u1', children: [el('div', { classes: ['query-text'], children: [textNode('User 1')] })] });
  const r1 = el('model-response', { id: 'r1', children: [el('div', { classes: ['markdown'], children: [textNode('Reply 1')] })] });
  const u2 = el('user-query', { id: 'u2', children: [el('div', { classes: ['query-text'], children: [textNode('User 2 unanswered')] })] });
  const u3 = el('user-query', { id: 'u3', children: [el('div', { classes: ['query-text'], children: [textNode('User 3')] })] });
  const r3 = el('model-response', { id: 'r3', children: [el('div', { classes: ['markdown'], children: [textNode('Reply 3')] })] });

  doc.childNodes = [r0, u1, r1, u2, u3, r3];
  const snap = run(buildReadConversationTurnsScript());

  assert.deepEqual(
    Array.from(snap.turns, (t) => ({ user: t.userText, assistant: t.assistantText })),
    [
      { user: '', assistant: 'Reply 0' },
      { user: 'User 1', assistant: 'Reply 1' },
      { user: 'User 2 unanswered', assistant: '' },
      { user: 'User 3', assistant: 'Reply 3' },
    ],
  );
});

test('buildReadConversationTurnsScript: nested query containers and collapsed file placeholders do not duplicate or pollute turns', () => {
  const { doc, el, run } = makeDomEnv();
  const placeholder = el('div', { classes: ['file-preview-container'], rect: { width: 516, height: 0 } });
  const queryText = el('div', { classes: ['query-text'], children: [el('p', { classes: ['query-text-line'], text: 'LocalMCP  hello' })] });
  const inner = el('div', { classes: ['user-query-container'], children: [queryText, placeholder] });
  const middle = el('user-query-content', { classes: ['user-query-container'], children: [inner] });
  const outer = el('span', { classes: ['user-query-container'], children: [middle] });
  const u0 = el('user-query', { children: [outer] });
  const r0 = el('model-response', {
    children: [el('message-content', { children: [el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode('world')] })] })],
  });
  const c0 = el('div', { id: 'conv-real-0', classes: ['conversation-container'], children: [u0, r0] });

  // A visible query paragraph may carry aria-hidden while a screen-reader label
  // supplies the accessible copy. Visible text must not be discarded as noise.
  const srLabel = el('h5', { classes: ['cdk-visually-hidden'], text: '你说 Visible question' });
  const visibleLine = el('p', { classes: ['query-text-line'], attrs: { 'aria-hidden': 'true' }, children: [textNode('Visible question')] });
  const u1 = el('user-query', { children: [el('div', { classes: ['query-text'], children: [srLabel, visibleLine] })] });
  const r1 = el('model-response', {
    children: [el('message-content', { children: [el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode('answer')] })] })],
  });
  const c1 = el('div', { id: 'conv-real-1', classes: ['conversation-container'], children: [u1, r1] });
  doc.childNodes = [c0, c1];

  const snap = run(buildReadConversationTurnsScript());
  assert.equal(snap.turns.length, 2);
  assert.equal(snap.turns[0].userText, 'LocalMCP  hello');
  assert.equal(snap.turns[0].assistantText, 'world');
  assert.equal(snap.turns[1].userText, 'Visible question');
  assert.equal(snap.turns[1].assistantText, 'answer');

  const base = run(buildReadyAndBaselineScript({ probe: true }));
  assert.equal(base.userQueryCount, 2);
  assert.equal(base.responseCount, 2);
});

test('buildReadConversationTurnsScript: fallback mode works via childNodes preorder even without compareDocumentPosition', () => {
  const { doc, el, run } = makeDomEnv();
  const r0 = el('model-response', { id: 'r0', children: [el('div', { classes: ['markdown'], children: [textNode('R0')] })] });
  const u1 = el('user-query', { id: 'u1', children: [el('div', { classes: ['query-text'], children: [textNode('U1')] })] });
  const r1 = el('model-response', { id: 'r1', children: [el('div', { classes: ['markdown'], children: [textNode('R1')] })] });
  for (const n of [r0, u1, r1]) n.compareDocumentPosition = undefined;
  const wrapper = el('main', { children: [r0, u1, r1] });
  doc.childNodes = [wrapper];

  const snap = run(buildReadConversationTurnsScript());
  assert.deepEqual(
    Array.from(snap.turns, (t) => ({ user: t.userText, assistant: t.assistantText })),
    [
      { user: '', assistant: 'R0' },
      { user: 'U1', assistant: 'R1' },
    ],
  );
});

test('buildReadyAndBaselineScript: reports hasDraft (text & composer attachments only), lastUserText, lastUserId, lastContainerId', () => {
  const { doc, el, run } = makeDomEnv();
  const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' }, text: '\u200B  \u00A0 ' });
  const u0 = el('user-query', {
    id: 'uq-0',
    children: [
      el('div', { classes: ['query-text'], children: [textNode('Historical image prompt')] }),
      el('user-query-file-preview', { attrs: { 'data-filename': 'old.png' } }),
    ],
  });
  const r0 = el('model-response', {
    id: 'mr-0',
    children: [el('message-content', { children: [el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode('OK')] })] })],
  });
  const c0 = el('div', { id: 'turn-0', classes: ['conversation-container'], children: [u0, r0] });
  doc.childNodes = [c0, editor];

  // Historical attachment preview inside .conversation-container MUST NOT set hasDraft=true!
  let base = run(buildReadyAndBaselineScript());
  assert.equal(base.ready, true);
  assert.equal(base.hasDraft, false);
  assert.equal(base.lastUserId, 'turn-0');
  assert.equal(base.lastContainerId, 'turn-0');
  assert.equal(base.lastUserText, 'Historical image prompt\n[图片: old.png]');

  // Composer attachment preview outside history MUST set hasDraft=true
  const composerPreview = el('uploader-file-preview', { attrs: { 'data-filename': 'draft.png' } });
  doc.childNodes = [c0, editor, composerPreview];
  base = run(buildReadyAndBaselineScript());
  assert.equal(base.hasDraft, true);

  // Composer text draft MUST set hasDraft=true
  doc.childNodes = [c0, editor];
  editor.textContent = 'user typing...';
  base = run(buildReadyAndBaselineScript());
  assert.equal(base.hasDraft, true);

  // Trailing unanswered user-query container updates lastContainerId & lastUserId
  const u1Only = el('user-query', { id: 'uq-1', children: [el('div', { classes: ['query-text'], children: [textNode('Latest pending')] })] });
  const c1Only = el('div', { id: 'turn-1', classes: ['conversation-container'], children: [u1Only] });
  doc.childNodes = [c0, c1Only, editor];
  base = run(buildReadyAndBaselineScript());
  assert.equal(base.lastUserId, 'turn-1');
  assert.equal(base.lastContainerId, 'turn-1');
  assert.equal(base.lastUserText, 'Latest pending');
});

test('buildReadResponseScript: returns lastUserText/lastUserId/userQueryCount and allows identical short reply only on confirmed new turn', () => {
  const { doc, el, run } = makeDomEnv();
  const c0 = el('div', {
    id: 'turn-0',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u0', children: [el('div', { classes: ['query-text'], children: [textNode('Ping 1')] })] }),
      el('model-response', { id: 'r0', children: [el('message-content', { children: [el('div', { classes: ['markdown'], children: [textNode('收到，测试正常。')] })] })] }),
    ],
  });
  const c1 = el('div', {
    id: 'turn-1',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u1', children: [el('div', { classes: ['query-text'], children: [textNode('Ping 2')] })] }),
      el('model-response', { id: 'r1', children: [el('message-content', { children: [el('div', { classes: ['markdown'], children: [textNode('收到，测试正常。')] })] })] }),
    ],
  });
  doc.childNodes = [c0, c1];

  // Confirmed new turn (userQueryCount grew 1 -> 2, user precedes model, same brand-new container)
  const snapNewShort = run(buildReadResponseScript(1, ['turn-0'], ['收到，测试正常。'], [], 1));
  assert.equal(snapNewShort.hasNew, true);
  assert.equal(snapNewShort.userQueryCount, 2);
  assert.equal(snapNewShort.lastUserId, 'turn-1');
  assert.equal(snapNewShort.lastUserText, 'Ping 2');
  assert.equal(snapNewShort.text, '收到，测试正常。');

  // Virtual scroll: userQueryCount stayed at 1, baselineLastUserId advanced 'turn-0' -> 'turn-1'
  doc.childNodes = [c1];
  const snapVirtualNewShort = run(
    buildReadResponseScript(1, ['turn-0'], ['收到，测试正常。'], [], 1, { baselineLastUserId: 'turn-0' }),
  );
  assert.equal(snapVirtualNewShort.hasNew, true);
  assert.equal(snapVirtualNewShort.lastUserId, 'turn-1');
  assert.equal(snapVirtualNewShort.text, '收到，测试正常。');

  // Long recycled sentence (>24 chars) MUST still be rejected even on a confirmed new turn
  const longText = '确实不应该继续走打地鼠式正则拦截的路——这是一段很长的历史回复句子。';
  const c2 = el('div', {
    id: 'turn-2',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u2', children: [el('div', { classes: ['query-text'], children: [textNode('Ping 3')] })] }),
      el('model-response', { id: 'r2', children: [el('message-content', { children: [el('div', { classes: ['markdown'], children: [textNode(longText)] })] })] }),
    ],
  });
  doc.childNodes = [c0, c2];
  const snapLong = run(buildReadResponseScript(1, ['turn-0'], [longText], [], 1, { baselineLastUserId: 'turn-0' }));
  assert.equal(snapLong.hasNew, true);
  assert.equal(snapLong.text, '');
  assert.equal(snapLong.recycledText, true);

  // A new long reply sharing only the old first 80 normalized chars must NOT be rejected as recycled.
  const sharedPrefix = '这是相同的前八十字归一化前缀，仅仅尾部落款不同。'.repeat(5);
  const oldLong = `${sharedPrefix}旧尾款A`;
  const newLong = `${sharedPrefix}新尾款B`;
  const c3 = el('div', {
    id: 'turn-3',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u3', children: [el('div', { classes: ['query-text'], children: [textNode('Ping 4')] })] }),
      el('model-response', { id: 'r3', children: [el('message-content', { children: [el('div', { classes: ['markdown'], children: [textNode(newLong)] })] })] }),
    ],
  });
  doc.childNodes = [c0, c3];
  const snapDistinctTail = run(buildReadResponseScript(1, ['turn-0'], [oldLong], [], 1, { baselineLastUserId: 'turn-0' }));
  assert.equal(snapDistinctTail.hasNew, true);
  assert.equal(snapDistinctTail.text, newLong);

  // Unconfirmed short reply (no user-query in DOM) MUST still be rejected
  const orphanResp = el('model-response', {
    id: 'orphan-r',
    children: [el('message-content', { children: [el('div', { classes: ['markdown'], children: [textNode('收到，测试正常。')] })] })],
  });
  doc.childNodes = [orphanResp];
  const snapOrphanShort = run(buildReadResponseScript(0, ['old-0'], ['收到，测试正常。'], [], 0));
  assert.equal(snapOrphanShort.hasNew, true);
  assert.equal(snapOrphanShort.text, '');
  assert.equal(snapOrphanShort.recycledText, true);
});

test('full baseline, history, and streaming share assistant extraction across 11-turn mixed DOM and enforce strict short-reply & finalRead guards', () => {
  const { doc, el, run } = makeDomEnv();
  const markEmptyInnerText = (node) => {
    Object.defineProperty(node, 'innerText', { get: () => '', configurable: true });
    return node;
  };
  const makePanel = (children, { offscreen = false, classes = ['markdown', 'markdown-main-panel'] } = {}) => {
    const p = el('div', { classes, children });
    return offscreen ? markEmptyInnerText(p) : p;
  };
  const makeTurn = (id, queryText, respChildren, { offscreen = false } = {}) => {
    const r = el('model-response', { id: `mr-${id}`, children: respChildren });
    if (offscreen) {
      markEmptyInnerText(r);
      for (const mc of r.querySelectorAll('message-content')) markEmptyInnerText(mc);
    }
    return el('div', {
      id,
      classes: ['conversation-container'],
      children: [
        el('user-query', { id: `uq-${id}`, children: [el('div', { classes: ['query-text'], children: [textNode(queryText)] })] }),
        r,
      ],
    });
  };

  // Build 11 diverse turns mixing multi-panel, offscreen empty innerText, attachments, thoughts, and noise buttons.
  const turnDefs = [
    {
      id: 'h-0',
      q: 'Q0 multi-panel',
      resp: [el('message-content', { children: [
        makePanel([el('p', { children: [textNode('First panel intro for turn zero.')] })]),
        makePanel([el('p', { children: [textNode('Second panel conclusion for turn zero.')] })]),
      ] })],
    },
    {
      id: 'h-1',
      q: 'Q1 offscreen multi-panel',
      offscreen: true,
      resp: [el('message-content', { children: [
        makePanel([el('p', { children: [textNode('Offscreen alpha panel with real textContent.')] })], { offscreen: true }),
        makePanel([el('p', { children: [textNode('Offscreen beta panel must still fingerprint cleanly.')] })], { offscreen: true }),
      ] })],
    },
    {
      id: 'h-2',
      q: 'Q2 attachment image',
      resp: [
        el('message-content', { children: [makePanel([textNode('See generated visual:')])] }),
        el('generated-image', { children: [el('img', { attrs: { alt: 'arch-diagram.png' } })] }),
      ],
    },
    {
      id: 'h-3',
      q: 'Q3 attachment file + multi-panel',
      resp: [
        el('message-content', { children: [
          makePanel([textNode('Summary part A.')]),
          makePanel([textNode('Summary part B with download.')]),
        ] }),
        el('a', { attrs: { download: 'report.pdf' }, text: 'report.pdf' }),
      ],
    },
    {
      id: 'h-4',
      q: 'Q4 noise button + code',
      resp: [el('message-content', { children: [makePanel([
        el('button', { text: 'Copy code' }),
        el('p', { children: [textNode('Run '), el('code', { children: [textNode('npm test -- --reporter=spec')] }), textNode(' in the repo root now.')] }),
      ])] })],
    },
    {
      id: 'h-5',
      q: 'Q5 thought + multi-panel',
      resp: [
        el('model-thoughts', { children: [textNode('Internal reasoning step 5')] }),
        el('message-content', { children: [
          makePanel([textNode('Answer 5 part one.')]),
          makePanel([textNode('Answer 5 part two.')]),
        ] }),
      ],
    },
    {
      id: 'h-6',
      q: 'Q6 offscreen markdown + attachment',
      offscreen: true,
      resp: [
        el('message-content', { children: [makePanel([
          el('p', { children: [textNode('Offscreen bullet intro:')] }),
          el('ul', { children: [el('li', { children: [textNode('item one')] }), el('li', { children: [textNode('item two')] })] }),
          el('p', { children: [textNode('离屏节点的 `Markdown` 混排与附件都必须参与完整正文指纹。'.repeat(28))] }),
        ], { offscreen: true })] }),
        el('a', { attrs: { download: 'data.csv' }, text: 'data.csv' }),
      ],
    },
    {
      id: 'h-7',
      q: 'Q7 multi-message-content',
      resp: [
        el('message-content', { children: [makePanel([textNode('Panel X from message-content 1.')])] }),
        el('message-content', { children: [makePanel([textNode('Panel Y from message-content 2.')])] }),
      ],
    },
    {
      id: 'h-8',
      q: 'Q8 long prose multi-panel',
      resp: [el('message-content', { children: [
        makePanel([textNode('第一段非常详细的分析说明内容用于校验长历史多面板哈希指纹必须完全一致。')]),
        makePanel([textNode('第二段补充结论同样参与完整指纹计算，不能被首面板截断漏掉。')]),
      ] })],
    },
    {
      id: 'h-9',
      q: 'Q9 short + attachment',
      resp: [
        el('message-content', { children: [makePanel([textNode('OK')])] }),
        el('generated-image', { children: [el('img', { attrs: { alt: 'thumb.png' } })] }),
      ],
    },
    {
      id: 'h-10',
      q: 'Q10 plain short',
      resp: [el('message-content', { children: [makePanel([textNode('收到，测试正常。')])] })],
    },
  ];

  const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
  const historyContainers = turnDefs.map((d) => makeTurn(d.id, d.q, d.resp, { offscreen: Boolean(d.offscreen) }));
  doc.childNodes = [...historyContainers, editor];

  // Lightweight probe mode must NOT bundle heavy extractBodyPanels / extractAssistantContent helpers.
  const probeScript = buildReadyAndBaselineScript({ probe: true });
  assert.equal(probeScript.includes('extractBodyPanels'), false);
  assert.equal(probeScript.includes('extractAssistantContent'), false);
  const probeSnap = run(probeScript);
  assert.equal(probeSnap.responseCount, 11);
  assert.equal(probeSnap.responseTextHeads.length, 1);

  // Full baseline and history extraction must agree on all 11 turns.
  const baseline = run(buildReadyAndBaselineScript());
  const history = run(buildReadConversationTurnsScript());
  assert.equal(baseline.responseCount, 11);
  assert.equal(baseline.responseTextHeads.length, 11);
  assert.equal(history.turns.length, 11);

  // Verify every historical turn is blocked if replayed under a brand-new container ID with real baselineLastUserId.
  // Turns 0..8 exceed 24 normalized chars (always blocked); turns 9..10 are <= 24 normalized chars
  // (blocked when allowIdenticalShortReply is false, allowed only when idle & confirmed new turn).
  for (let i = 0; i < turnDefs.length; i += 1) {
    const def = turnDefs[i];
    const isShort = i >= 9;
    const replayTurn = makeTurn(`replay-${i}`, `New user ${i}`, def.resp, { offscreen: Boolean(def.offscreen) });
    doc.childNodes = [replayTurn, editor];
    const opts = {
      baselineLastUserId: baseline.lastUserId,
      finalRead: true,
      ...(isShort ? { allowIdenticalShortReply: false } : {}),
    };
    const snapFinal = run(buildReadResponseScript(
      baseline.responseCount,
      baseline.responseIds,
      baseline.responseTextHeads,
      baseline.thoughtTextHeads,
      baseline.userQueryCount,
      opts,
    ));
    assert.equal(snapFinal.hasNew, true, `case ${def.id}: hasNew`);
    assert.equal(snapFinal.text, '', `case ${def.id}: recycled history must be blocked even with baselineLastUserId & sameNewContainer`);
    assert.equal(snapFinal.recycledText, true, `case ${def.id}: recycledText must be true when blocked`);

    const snapStream = run(buildReadResponseScript(
      baseline.responseCount, baseline.responseIds, baseline.responseTextHeads, baseline.thoughtTextHeads,
      baseline.userQueryCount, { ...opts, finalRead: false },
    ));
    assert.equal(snapStream.text, '', `case ${def.id}: streaming recycled history must be blocked`);
    if (!def.offscreen) assert.equal(snapStream.recycledText, true, `case ${def.id}: visible replay must be identified`);
  }

  // Verify h-5 thought head was also captured by full baseline.
  assert.ok(baseline.thoughtTextHeads.includes('Internal reasoning step 5'));

  // Verify baseline.responseTextHeads matches history.turns assistantText for all 11 turns.
  const normalize = vm.runInNewContext(`${DOM_NORM_FINGERPRINT_PREAMBLE}\nnormalizeFingerprint`);
  assert.match(baseline.responseTextHeads[6], /^.{80}::[a-f0-9]{16}\.[0-9a-z]+$/);
  for (let i = 0; i < history.turns.length; i += 1) {
    assert.equal(baseline.responseTextHeads[i], normalize(history.turns[i].assistantText), `turn ${i}: full fingerprint`);
  }

  // Long recycled reply (>24 chars) with sameNewContainer && userIdAdvanced MUST be rejected (no length bypass).
  const longTurn = makeTurn('new-long', 'Follow up', [el('message-content', { children: [
    makePanel([textNode('第一段非常详细的分析说明内容用于校验长历史多面板哈希指纹必须完全一致。')]),
    makePanel([textNode('第二段补充结论同样参与完整指纹计算，不能被首面板截断漏掉。')]),
  ] })]);
  doc.childNodes = [longTurn, editor];
  const snapLongBypass = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId },
  ));
  assert.equal(snapLongBypass.hasNew, true);
  assert.equal(snapLongBypass.text, '');
  assert.equal(snapLongBypass.recycledText, true);

  // One panel can have a layout while another is still off screen. The
  // visible fragment alone has a different fingerprint from the whole reply.
  const partial = makeTurn('partial', 'Next question', [el('message-content', { children: [
    makePanel([textNode('First panel intro for turn zero.')]),
    makePanel([textNode('Second panel conclusion for turn zero.')], { offscreen: true }),
  ] })]);
  doc.childNodes = [partial, editor];
  const fragment = run(buildReadResponseScript(baseline.responseCount, baseline.responseIds,
    baseline.responseTextHeads, [], baseline.userQueryCount, { baselineLastUserId: baseline.lastUserId }));
  assert.equal(fragment.text, '');
  assert.equal(fragment.recycledText, true);

  // Identical short reply with real baselineLastUserId: blocked while busy, allowed once finished, blocked when disabled.
  const shortTurn = makeTurn('new-short', 'Ping again', [el('message-content', { children: [makePanel([textNode('收到，测试正常。')])] })]);
  const stopBtn = el('button', { classes: ['stop-button'], attrs: { 'aria-label': 'Stop' } });
  doc.childNodes = [shortTurn, stopBtn, editor];
  const snapShortBusy = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId },
  ));
  assert.equal(snapShortBusy.busy, true);
  assert.equal(snapShortBusy.text, '');
  assert.equal(snapShortBusy.recycledText, true);

  const snapShortBusyFinal = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId, finalRead: true },
  ));
  assert.equal(snapShortBusyFinal.busy, true);
  assert.equal(snapShortBusyFinal.text, '');
  assert.equal(snapShortBusyFinal.recycledText, true);

  doc.childNodes = [shortTurn, editor];
  const snapShortDone = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId },
  ));
  assert.equal(snapShortDone.busy, false);
  assert.equal(snapShortDone.text, '收到，测试正常。');
  assert.equal(snapShortDone.recycledText, false);

  const snapShortDisabled = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId, allowIdenticalShortReply: false },
  ));
  assert.equal(snapShortDisabled.text, '');
  assert.equal(snapShortDisabled.recycledText, true);

  for (const length of [24, 25]) {
    const repeated = '字'.repeat(length);
    const copy = id => makeTurn(id, `Question ${id}`, [el('message-content', { children: [makePanel([textNode(repeated)])] })]);
    doc.childNodes = [copy('previous'), copy('latest'), editor];
    const snap = run(buildReadResponseScript(1, ['previous'], [repeated], [], 1, { baselineLastUserId: 'previous' }));
    assert.equal(snap.text, length === 24 ? repeated : '');
    const late = run(buildReadConversationTurnsScript({ recovery: true }));
    assert.equal(Boolean(late.turns.at(-1).recycledText), length > 24);
  }

  // Offscreen brand-new response: streaming skips empty innerText, finalRead:true reads clean text.
  const offscreenNew = makeTurn(
    'new-offscreen',
    'Brand new question',
    [el('message-content', { children: [makePanel([textNode('Brand new offscreen answer text.')], { offscreen: true })] })],
    { offscreen: true },
  );
  doc.childNodes = [offscreenNew, editor];
  const snapOffStream = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId },
  ));
  assert.equal(snapOffStream.text, '');
  assert.equal(snapOffStream.recycledText, false);

  const snapOffFinal = run(buildReadResponseScript(
    baseline.responseCount,
    baseline.responseIds,
    baseline.responseTextHeads,
    baseline.thoughtTextHeads,
    baseline.userQueryCount,
    { baselineLastUserId: baseline.lastUserId, finalRead: true },
  ));
  assert.equal(snapOffFinal.text, 'Brand new offscreen answer text.');
  assert.equal(snapOffFinal.recycledText, false);

  // finalRead:true MUST NOT bypass ownership/doc-order guard (user after response).
  const oldRespOnly = el('model-response', {
    id: 'mr-old',
    children: [el('message-content', { children: [makePanel([textNode('Old text')], { offscreen: true })] })],
  });
  markEmptyInnerText(oldRespOnly);
  const laterUser = el('user-query', { id: 'uq-later', children: [el('div', { classes: ['query-text'], children: [textNode('Later Q')] })] });
  doc.childNodes = [oldRespOnly, laterUser, editor];
  const snapOrderBlocked = run(buildReadResponseScript(
    0,
    ['other-id'],
    [],
    [],
    0,
    { finalRead: true },
  ));
  assert.equal(snapOrderBlocked.hasNew, false);
  assert.equal(snapOrderBlocked.text, '');
  assert.equal(snapOrderBlocked.recycledText, false);
});

test('buildFocusInputScript, buildVerifyComposerScript, buildClickSendScript, buildCheckPageChatIdScript enforce draft & navigation guards', () => {
  const { doc, el, run, setHref } = makeDomEnv([], { href: 'https://gemini.google.com/app/target99' });
  const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' }, text: 'important draft' });
  const sendBtn = el('button', { classes: ['send-button'], attrs: { 'aria-label': 'Send' } });
  let clicked = 0;
  sendBtn.onClick = () => { clicked += 1; };
  doc.childNodes = [editor, sendBtn];

  // preserveDraft: true refuses to delete existing draft text
  const refText = run(buildFocusInputScript({ preserveDraft: true, expectedChatId: 'app:target99' }));
  assert.equal(refText.ok, false);
  assert.equal(refText.code, 'DRAFT_EXISTS');
  assert.equal(editor.textContent, 'important draft');

  // Legacy default (no args) still clears draft
  const legacyFocus = run(buildFocusInputScript());
  assert.equal(legacyFocus.ok, true);
  assert.equal(editor.textContent, '');

  // Composer attachment blocks when allowUploadedAttachments is false, passes when true
  const att = el('uploader-file-preview', { attrs: { 'data-filename': 'photo.png' } });
  doc.childNodes = [editor, sendBtn, att];
  const refAtt = run(buildFocusInputScript({ preserveDraft: true, allowUploadedAttachments: false, expectedChatId: 'app:target99' }));
  assert.equal(refAtt.ok, false);
  assert.equal(refAtt.code, 'DRAFT_ATTACHMENTS_EXIST');
  const okAtt = run(buildFocusInputScript({ preserveDraft: true, allowUploadedAttachments: true, expectedChatId: 'app:target99' }));
  assert.equal(okAtt.ok, true);

  // Verification checks text landed & attachment policy
  editor.textContent = 'Hello world';
  assert.equal(
    run(buildVerifyComposerScript({ expectedChatId: 'app:target99', expectedText: 'Hello world', requireText: true, allowUploadedAttachments: true })).ok,
    true,
  );
  assert.equal(
    run(buildVerifyComposerScript({ expectedChatId: 'app:target99', expectedText: 'Different text', requireText: true, allowUploadedAttachments: true })).code,
    'INPUT_VERIFY_FAILED',
  );
  assert.equal(
    run(buildVerifyComposerScript({ expectedChatId: 'app:target99', expectedText: 'Hello world', requireText: true, allowUploadedAttachments: false })).code,
    'DRAFT_ATTACHMENTS_EXIST',
  );

  // Navigation mismatch blocks focus, checkPage, verify, and atomic clickSend
  setHref('https://gemini.google.com/app/other88');
  assert.equal(run(buildCheckPageChatIdScript('app:target99')).code, 'CHAT_ID_MISMATCH');
  assert.equal(run(buildFocusInputScript({ preserveDraft: true, expectedChatId: 'app:target99' })).code, 'CHAT_ID_MISMATCH');
  const blockedClick = run(buildClickSendScript({ expectedChatId: 'app:target99' }));
  assert.equal(blockedClick.clicked, false);
  assert.equal(blockedClick.blocked, true);
  assert.equal(blockedClick.code, 'CHAT_ID_MISMATCH');
  assert.equal(clicked, 0);
});

test('composer and history count individual previews inside the navigation shell and query carousel', () => {
  const { doc, el, run } = makeDomEnv();
  const collapsed = { width: 480, height: 0 };
  const preview = () => el('user-query-file-preview', { rect: collapsed, children: [
    el('div', { classes: ['file-preview-container'], children: [el('button', { children: [el('img')] })] }),
  ] });
  const user = el('user-query', { children: [el('div', { classes: ['query-text'], text: 'Is this [图片]?' }),
    el('div', { classes: ['file-preview-container'], children: [el('user-query-file-carousel', { children: [preview(), preview()] })] })] });
  const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' } });
  const input = el('input', { attrs: { type: 'file', accept: 'image/*,video/*' } });
  const send = el('button', { classes: ['send-button'], attrs: { 'aria-label': '发送' } });
  const form = el('fieldset', { children: [editor, input, send, el('div', { classes: ['file-preview-container'], rect: collapsed })] });
  doc.childNodes = [el('side-navigation-v2', { children: [el('bard-sidenav-container', { children: [
    el('bard-sidenav', { children: [el('uploader-file-preview')] }), user, form,
  ] })] })];
  const b = run(buildReadyAndBaselineScript());
  assert.equal(b.ready, true);
  assert.equal(b.hasDraft, false);
  assert.equal(b.lastUserPlainText, 'Is this [图片]?');
  assert.equal(b.lastUserAttachmentCount, 2);
  assert.equal(run(buildReadConversationTurnsScript()).turns[0].userAttachmentCount, 2);
  assert.equal(run(buildFindImageFileInputScript()), input);
  const newFile = () => el('uploader-file-preview', { children: [el('div', { classes: ['file-preview'], children: [el('img')] })] });
  form.appendChild(newFile());
  assert.equal(run(buildFindImageFileInputScript()), null);
  assert.equal(run(buildFocusInputScript({ preserveDraft: true })).code, 'DRAFT_ATTACHMENTS_EXIST');
  const upload = buildCheckUploadReadyScript(0, { count: 2, token: 'batch' });
  assert.equal(run(upload).ready, false);
  form.appendChild(newFile());
  assert.equal(run(upload).ready, true);
  const opts = { allowUploadedAttachments: true, expectedAttachmentCount: 2, attachmentToken: 'batch', requireText: false };
  assert.equal(run(buildVerifyComposerScript(opts)).ok, true);
  form.childNodes.pop();
  form.appendChild(newFile());
  assert.equal(run(buildVerifyComposerScript(opts)).code, 'ATTACHMENT_MISMATCH');
  assert.equal(run(buildClickSendScript(opts)).code, 'ATTACHMENT_MISMATCH');
});

test('bound image requests cannot stage an incomplete batch or downgrade to a text-only send', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-incomplete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'one.png');
  fs.writeFileSync(file, Buffer.from([137, 80, 78, 71]));
  const images = [{ path: file }, { path: path.join(dir, 'missing.png') }];
  const env = makeDomEnv();
  const editor = env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' } });
  const option = env.el('mat-option', { text: 'LocalMCP', attrs: { 'data-item-key': '0:custom_tool::LocalMCP' } });
  option.onClick = () => {
    editor.textContent = '';
    editor.appendChild(env.el('span', { attrs: { 'data-at-mention-chip': 'true', 'data-mention-tool-name': 'custom_tool', 'data-doc-chip-title': 'LocalMCP' } }));
  };
  env.doc.childNodes = [editor, option];
  const calls = [];
  const client = { async send(method, params) {
    calls.push(method);
    if (method === 'Runtime.evaluate') return { result: { value: env.run(params.expression) } };
    return {};
  } };
  const promptText = formatImageDeliveryManifest(images, { source: 'user-attachment' }) + '\n\nQuestion';
  const journal = { prepare: () => calls.push('prepare') };
  await assert.rejects(submitBoundPrompt({ client, mentionName: 'LocalMCP', expectedChatId: 'app:chat1234' },
    env.run(buildReadyAndBaselineScript()), journal, { images, promptText, pollIntervalMs: 1 }),
    err => err.code === 'ATTACHMENT_UPLOAD_FAILED' && err.submitted === false);
  assert.equal(calls.includes('DOM.setFileInputFiles'), false);
  assert.equal(calls.includes('Input.insertText'), false);
  assert.equal(calls.includes('prepare'), false);
});

test('editing a historical question protects both the draft and the original history, even when the edit is empty', () => {
  const { doc, el, run } = makeDomEnv();
  const edit = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' } });
  const composer = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' } });
  doc.childNodes = [el('user-query', { children: [edit] }), composer];
  edit.focus();
  for (const value of ['', 'uncommitted']) {
    edit.textContent = value;
    assert.equal(run(buildReadyAndBaselineScript()).hasDraft, true);
    assert.equal(run(buildReadConversationTurnsScript()).editing, true);
    assert.equal(run(buildReadResponseScript(0, [], [], [], 0)).editing, true);
    assert.equal(run(buildFocusInputScript({ preserveDraft: true })).code, 'HISTORY_EDITING');
    assert.equal(run(buildClickSendScript({ requireText: true })).code, 'HISTORY_EDITING');
    assert.equal(doc.activeElement, edit);
    assert.equal(edit.textContent, value);
  }
});

test('only visible response notices terminate a turn, including partial answers and English failures', () => {
  const { doc, el, run } = makeDomEnv();
  const content = el('message-content');
  const marker = el('div', { classes: ['info-content'], text: '你已让系统停止这条回答' });
  const response = el('model-response', { children: [content] });
  doc.childNodes = [el('user-query', { text: 'Q' }), response];
  const last = () => run(buildReadConversationTurnsScript()).turns[0];
  const live = () => run(buildReadResponseScript(0, [], [], [], 0));
  assert.equal(last().assistantText, '');
  assert.equal(live().terminal, '');
  response.appendChild(el('div', { classes: ['response-footer'], children: [el('response-info-line', { children: [marker] })] }));
  assert.equal(live().terminal, 'stopped');
  assert.equal(last().assistantText, '[用户已停止生成]');
  content.textContent = 'partial';
  assert.equal(last().assistantText, 'partial\n\n[用户已停止生成]');
  marker.textContent = 'Something went wrong. Please try again.';
  assert.equal(last().terminal, 'failed');
  assert.equal(live().terminal, 'failed');
  response.childNodes.pop();
  response.appendChild(el('div', { classes: ['response-stopped'], text: '已停止生成', rect: { width: 5, height: 0 } }));
  content.textContent = '你已让系统停止这条回答';
  assert.equal(last().assistantText, '你已让系统停止这条回答');
  assert.equal(live().terminal, '');
});

test('mention and model selection reject prefix matches, ambiguous labels and connection prompts', () => {
  const { doc, el, run } = makeDomEnv();
  const clicked = [];
  const option = (text, key) => {
    const node = el('mat-option', { text, attrs: { 'data-item-key': key } });
    node.onClick = () => clicked.push(text);
    return node;
  };
  const menu = el('div', { classes: ['at-mentions-v2-panel'], children: [
    option('LocalMCP Workspace'), option('LocalMCP\n关联'), option('LocalMCP', '2:other::Other'),
  ] });
  doc.childNodes = [menu];
  const choose = buildClickMentionOptionScript('LocalMCP');
  assert.equal(run(choose).selected, false);
  menu.appendChild(option('LocalMCP', '1:tool_a::LocalMCP'));
  assert.equal(run(choose).tool, 'tool_a');
  menu.appendChild(option('LocalMCP', '2:tool_b::LocalMCP'));
  assert.equal(run(choose).selected, false);
  const button = el('button', { attrs: { 'data-test-id': 'bard-mode-menu-button' }, text: 'Neon高' });
  button.onClick = () => clicked.push('opened');
  doc.childNodes = [button, option('Neon Pro')];
  const check = buildDetectModelSwitcherScript('Neon', { open: false });
  assert.equal(run(check).alreadySelected, true);
  button.textContent = 'Neon High';
  assert.equal(run(check).alreadySelected, true);
  button.textContent = 'GeminiNeon';
  assert.equal(run(check).alreadySelected, true);
  button.textContent = 'Gemini Neon 高';
  assert.equal(run(check).alreadySelected, true);
  button.textContent = 'GeminiHelium';
  assert.equal(run(buildDetectModelSwitcherScript('Helium', { open: false })).alreadySelected, true);
  assert.equal(run(check).alreadySelected, false);
  button.textContent = 'Gemini自动';
  assert.equal(run(buildDetectModelSwitcherScript('自动', { open: false })).alreadySelected, true);
  button.textContent = 'Gemini Neon Pro';
  assert.equal(run(check).alreadySelected, false);
  button.textContent = 'Neon Pro';
  assert.equal(run(check).alreadySelected, false);
  assert.equal(run(buildClickModelOptionScript('Neon')).selected, false);

  // Structured logo-pill spans (<span class="picker-primary-text"> + <span class="picker-secondary-text">)
  const pillBtn = el('gem-button', {
    attrs: { 'data-test-id': 'bard-mode-menu-button' },
    children: [
      el('button', {
        children: [
          el('div', {
            classes: ['logo-pill-text'],
            children: [
              el('span', { classes: ['picker-primary-text'], text: 'Gemini' }),
              el('span', { classes: ['picker-secondary-text'], text: 'Neon' }),
            ],
          }),
        ],
      }),
    ],
  });
  doc.childNodes = [pillBtn];
  assert.equal(run(buildDetectModelSwitcherScript('Neon', { open: false })).alreadySelected, true);
  assert.equal(run(buildDetectModelSwitcherScript('Helium', { open: false })).alreadySelected, false);
  assert.equal(run(buildDetectModelSwitcherScript('Gemini', { open: false })).alreadySelected, false);
  // Model + non-thinking secondary ("Neon" + "Pro") must NOT match "Neon"
  const primarySpan = pillBtn.querySelector('.picker-primary-text');
  const secondarySpan = pillBtn.querySelector('.picker-secondary-text');
  primarySpan.textContent = 'Neon';
  secondarySpan.textContent = 'Pro';
  assert.equal(run(buildDetectModelSwitcherScript('Neon', { open: false })).alreadySelected, false);
  assert.equal(run(buildDetectModelSwitcherScript('Neon Pro', { open: false })).alreadySelected, true);
  // Model + thinking level ("Neon" + "高") matches "Neon"
  secondarySpan.textContent = '高';
  assert.equal(run(buildDetectModelSwitcherScript('Neon', { open: false })).alreadySelected, true);
  assert.deepEqual(clicked, ['LocalMCP']);
});

// The webpage replaces the entire menu on a model change. No level exists
// in the DOM until the *current* model's thinking group has been expanded.
function makePickerPage() {
  const env = makeDomEnv();
  const { el, doc, run, win } = env;
  const button = el('button', { attrs: { 'data-test-id': 'bard-mode-menu-button' } });
  const send = el('button', { classes: ['send-button'] });
  const root = el('div');
  doc.childNodes = [button, el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' } }), send, root];
  const state = {
    model: 'Auto', levels: { Auto: null, Helium: ['低', '中', '高'], Neon: ['Low', 'High'] },
    checked: { Helium: '低', Neon: 'High' }, disabled: [], clicks: [], opens: 0, escapes: 0, snapshots: [],
  };
  function updateButton() {
    const selected = state.checked[state.model];
    button.textContent = !selected || ['低', 'Low'].includes(selected) ? `Gemini${state.model}` : `${state.model} ${selected}`;
  }
  updateButton();
  const close = () => { root.childNodes = []; };
  send.onClick = () => state.clicks.push('send');
  const radio = (checked, attrs = {}) => ({ role: 'menuitemradio', 'aria-checked': String(checked), ...attrs });
  function open() {
    state.opens++;
    if (state.ignoreOpen) return;
    close();
    const menu = root.appendChild(el('gem-menu', { attrs: { 'data-test-id': 'gem-mode-menu' } }));
    for (const name of [...Object.keys(state.levels), 'Carbon']) {
      const row = menu.appendChild(el('gem-menu-item', {
        text: name, attrs: radio(state.model === name, { 'data-mode-id': name === 'Carbon' ? 'upsell_1' : `id_${name}` }),
      }));
      row.onClick = () => {
        state.clicks.push(name);
        if (!state.ignoreModel) state.model = name;
        updateButton();
        close();
      };
    }
    if (!state.levels[state.model]) return;
    const group = menu.appendChild(el('gem-menu-item', { attrs: { value: 'thinking_level', 'aria-expanded': 'false' } }));
    function renderLevels() {
      group.childNodes = [];
      for (const name of state.levels[state.model]) {
        const item = group.appendChild(el('gem-menu-item', {
          attrs: radio(state.checked[state.model] === name, { 'aria-disabled': String(state.disabled.includes(name)) }),
          children: [el('span', { classes: ['label'], text: name }), el('span', { classes: ['sublabel'], text: 'details' })],
        }));
        item.onClick = () => {
          state.clicks.push(name);
          if (!state.ignoreLevel) state.checked[state.model] = name;
          state.onLevelClick?.(name);
          updateButton();
          if (state.keepOpen) renderLevels();
          else close();
        };
      }
    }
    group.onClick = () => {
      if (state.ignoreExpand) return;
      group.setAttribute('aria-expanded', 'true');
      renderLevels();
      state.onExpand?.(renderLevels);
    };
  }
  button.onClick = open;
  const client = { async send(method, params) {
    if (method === 'Input.dispatchKeyEvent' && params.key === 'Escape') {
      state.escapes++;
      if (state.onEscape) state.onEscape();
      else close();
      return {};
    }
    assert.equal(method, 'Runtime.evaluate');
    if (state.page?.hidden !== undefined) {
      doc.hidden = state.page.hidden;
      doc.visibilityState = doc.hidden ? 'hidden' : 'visible';
      doc.hasFocus = () => !doc.hidden;
    }
    const value = !state.useDomProbe && params.expression.includes('ready: inputFound')
      ? { ready: true, busy: false, href: win.location.href, ...state.page }
      : run(params.expression);
    return { result: { value: structuredClone(value) } };
  } };
  const sync = (settings = {}) => syncModelPicker(client, undefined, {
    expectedChatId: 'app:chat1234', timeoutMs: 1000, pollIntervalMs: 4,
    onSnapshot: (models, current) => state.snapshots.push({ models, current }), ...settings,
  });
  return { ...env, state, client, sync, root, button, open, close, updateButton };
}

function backgroundPicker() {
  const fixture = makePickerPage();
  const { doc, win, run, state, updateButton } = fixture;
  Object.assign(doc, { hidden: true, visibilityState: 'hidden', hasFocus: () => false });
  win.performance = { timeOrigin: 1234 };
  state.model = 'Helium';
  updateButton();
  const page = run(buildReadyAndBaselineScript({ probe: true }));
  return { ...fixture, settings: { page, modelLabel: 'Helium', timeoutMs: 160, allowMenuRecovery: true } };
}

// A hidden Chrome window can retain focus on the empty editor. The Gemini
// popover lives under the same switcher as its dedicated toggle button.
function retainEditorFocus({ doc, win, el, root, button, state, close, open }) {
  Object.assign(doc, { hidden: true, visibilityState: 'hidden', hasFocus: () => true });
  win.performance = { timeOrigin: 1234 };
  win.navigator = { userActivation: { isActive: false } };
  doc.querySelector('.ql-editor').focus();
  root.setAttribute('data-test-id', 'bard-mode-popover-menu');
  const trigger = el('gem-button', { attrs: { 'data-test-id': 'bard-mode-menu-button' }, children: [button] });
  button.setAttribute('data-test-id', '');
  const switcher = el('bard-mode-switcher', { children: [trigger, root] });
  switcher.matches = sel => sel === ':hover' && !!state.hover;
  doc.childNodes = [...doc.childNodes.filter(n => n !== root && n !== button), switcher];
  state.useDomProbe = true;
  state.toggles = 0;
  button.onClick = trigger.onClick = () => {
    if (!root.childNodes.length) return open();
    state.toggles++;
    if (!state.stuck) close();
  };
  return { trigger, switcher };
}

test('picker closes its own hidden popover when Chrome retains editor focus, including on cancellation', async () => {
  const f = backgroundPicker();
  retainEditorFocus(f);
  const { sync, state, settings, root, doc } = f;
  const editor = doc.activeElement;
  const pick = { ...settings, reasoningEffort: 'low' };
  assert.deepEqual((await sync({ ...pick, inspectOnly: true, allowMenuRecovery: false })).efforts, ['low', 'medium', 'high']);
  assert.equal((await sync(pick)).verified.reasoningEffort, 'low');
  const controller = new AbortController();
  state.onExpand = () => controller.abort();
  await assert.rejects(sync({ ...pick, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(doc.activeElement, editor);
  assert.equal(root.childNodes.length, 0);
  assert.equal(state.toggles, 3);
  assert.equal(state.escapes, 0);
  assert.deepEqual(state.clicks, []);
});

test('picker recovers an expanded matching hidden popover with retained focus only for its bound send', async () => {
  const f = backgroundPicker();
  retainEditorFocus(f);
  f.open();
  f.root.querySelector('[value="thinking_level"]').click();
  const pick = { ...f.settings, reasoningEffort: 'low' };
  for (const overrides of [
    { inspectOnly: true, allowMenuRecovery: false }, { allowMenuRecovery: false },
    { modelLabel: 'Neon' }, { reasoningEffort: 'high' }, { page: { ...pick.page, tabTaken: true } },
  ]) {
    await assert.rejects(f.sync({ ...pick, ...overrides }), { status: 'busy', submitted: false });
  }
  assert.equal(f.state.toggles, 0);
  assert.equal((await f.sync(pick)).verified.reasoningEffort, 'low');
  assert.equal(f.root.childNodes.length, 0);
  assert.equal(f.state.opens, 1);
  assert.equal(f.state.toggles, 1);
  assert.equal(f.state.escapes, 0);
  assert.deepEqual(f.state.clicks, []);
});

test('picker rechecks a retained-focus selection and draft inside the final toggle', async () => {
  for (const change of ['level', 'draft', 'foreground', 'account', 'history']) {
    const f = backgroundPicker();
    retainEditorFocus(f);
    f.open();
    f.root.querySelector('[value="thinking_level"]').click();
    const original = f.client.send;
    let checked = false;
    f.client.send = (method, params) => {
      if (params.expression?.includes('bard-mode-popover-menu')) {
        checked = true;
        if (change === 'level') f.root.querySelector('[value="thinking_level"] [aria-checked="true"]').setAttribute('aria-checked', 'false');
        if (change === 'draft') f.doc.activeElement.textContent = 'unsent';
        if (change === 'foreground') f.doc.hidden = false;
        if (change === 'account') f.setHref('https://gemini.google.com/u/1/app/chat1234');
        if (change === 'history') f.doc.childNodes.push(f.el('user-query', { text: 'new question' }));
      }
      return original(method, params);
    };
    await assert.rejects(f.sync({ ...f.settings, reasoningEffort: 'low' }), { submitted: false }, change);
    assert.equal(checked, true, change);
    assert.equal(f.state.toggles, 0, change);
    assert.equal(f.state.escapes, 0, change);
    assert.deepEqual(f.state.clicks, [], change);
  }
});

test('picker will not toggle an active, changed or ambiguous hidden popover, or fall back to Escape', async () => {
  for (const change of ['visible', 'draft', 'menu focus', 'hover', 'user activity', 'modal', 'detached', 'duplicate', 'reload', 'stuck']) {
    const f = backgroundPicker();
    const { trigger, switcher } = retainEditorFocus(f);
    const { doc, win, state, root, el } = f;
    state.onExpand = () => {
      if (change === 'visible') doc.visibilityState = 'visible';
      if (change === 'draft') doc.activeElement.textContent = 'draft';
      if (change === 'menu focus') root.querySelector('gem-menu').focus();
      if (change === 'hover') state.hover = true;
      if (change === 'user activity') win.navigator.userActivation.isActive = true;
      if (change === 'modal') doc.childNodes.push(el('div', { attrs: { role: 'dialog' } }));
      if (change === 'detached') root.parentElement = null;
      if (change === 'duplicate') switcher.appendChild(el('gem-button', { attrs: { 'data-test-id': trigger.getAttribute('data-test-id') } }));
      if (change === 'reload') win.performance.timeOrigin++;
      if (change === 'stuck') state.stuck = true;
    };
    await assert.rejects(f.sync(f.settings), { submitted: false }, change);
    assert.equal(state.toggles, change === 'stuck' ? 1 : 0, change);
    assert.equal(state.escapes, 0, change);
    assert.equal(state.opens, 1, change);
    assert.deepEqual(state.clicks, [], change);
  }
});

test('picker waits through both exit animations and never presses Escape on the closing previous menu', async () => {
  const { sync, state, open, close, root, settings } = backgroundPicker();
  open();
  setTimeout(close, 12);
  state.onEscape = () => setTimeout(close, 12);
  await sync({ ...settings, inspectOnly: true });
  assert.equal(state.opens, 2);
  assert.equal(state.escapes, 1);
  assert.equal(root.childNodes.length, 0);
});

test('picker closes the remaining parent after Escape collapses thinking levels, ready for the next send', async () => {
  const { sync, state, close, root, settings } = backgroundPicker();
  state.onEscape = () => {
    if (state.escapes === 1) {
      const group = root.querySelector('[value="thinking_level"]');
      assert.equal(group.getAttribute('aria-expanded'), 'true');
      group.setAttribute('aria-expanded', 'false');
      group.childNodes = [];
    } else close();
  };
  await sync({ ...settings, inspectOnly: true });
  assert.equal(root.childNodes.length, 0);
  assert.equal(state.escapes, 2);
  assert.equal((await sync(settings)).verified.modelLabel, 'Helium');
  assert.equal(state.escapes, 3);
  assert.deepEqual(state.clicks, []);
});

test('picker only recovers one idle background menu for the same bound document on send', async () => {
  const { sync, state, open, root, settings } = backgroundPicker();
  open();
  assert.equal((await sync(settings)).verified.modelLabel, 'Helium');
  assert.equal(state.opens, 2);
  assert.equal(state.escapes, 2);
  assert.deepEqual(state.clicks, []);
  assert.equal(root.childNodes.length, 0);
  for (const reason of ['foreground', 'focused', 'probe', 'different tab', 'unknown document', 'hasDraft', 'editing', 'busy', 'attachmentCount', 'multiple']) {
    const f = backgroundPicker();
    f.open();
    if (reason === 'foreground') f.doc.visibilityState = 'visible';
    else if (reason === 'focused') f.doc.hasFocus = () => true;
    else if (reason === 'probe') f.settings.inspectOnly = true;
    else if (reason === 'different tab') f.settings.allowMenuRecovery = false;
    else if (reason === 'unknown document') delete f.settings.page;
    else if (reason === 'multiple') f.root.appendChild(f.el('gem-menu', { attrs: { 'data-test-id': 'gem-mode-menu' } }));
    else f.state.page = { [reason]: 1 };
    await assert.rejects(f.sync(f.settings), { status: 'busy', submitted: false }, reason);
    assert.equal(f.state.escapes, 0, reason);
    assert.equal(f.state.opens, 1, reason);
    assert.deepEqual(f.state.clicks, [], reason);
  }
});

test('picker stops recovery on a tab switch or reload and bounds attempts if a menu is stuck', async () => {
  for (const change of ['foreground', 'reload', 'draft', 'stuck']) {
    const { sync, settings, state, open, doc, win } = backgroundPicker();
    open();
    state.onEscape = () => {
      if (change === 'foreground') doc.hidden = false;
      if (change === 'reload') win.performance.timeOrigin++;
      if (change === 'draft') state.page = { hasDraft: true };
    };
    await assert.rejects(sync(settings), { submitted: false });
    assert.equal(state.opens, 1);
    assert.equal(state.escapes, change === 'stuck' ? 2 : 1);
    assert.deepEqual(state.clicks, []);
  }
});

test('picker cleanup survives cancellation and never masks the original selection error', async () => {
  const f = backgroundPicker();
  const controller = new AbortController();
  f.state.onExpand = () => controller.abort();
  await assert.rejects(f.sync({ ...f.settings, signal: controller.signal }), { name: 'AbortError' });
  assert.equal(f.state.escapes, 1);
  assert.equal(f.root.childNodes.length, 0);
  for (const modelLabel of ['Helium', 'Missing']) {
    const { sync, settings, state } = backgroundPicker();
    state.onEscape = () => {};
    await assert.rejects(sync({ ...settings, modelLabel }), {
      status: modelLabel === 'Missing' ? 'model_missing' : 'busy', submitted: false,
    });
    assert.equal(state.escapes, 2);
    assert.deepEqual(state.clicks, []);
  }
});

test('a first-send picker never changes or dismisses a menu on a replacement document or account', async () => {
  for (const change of ['reload', 'account']) {
    const { sync, run, win, setHref, button, open, state } = makePickerPage();
    setHref('https://gemini.google.com/app');
    win.performance = { timeOrigin: 1234 };
    const startupPage = run(buildReadyAndBaselineScript({ probe: true }));
    assert.equal(startupPage.documentId, 1234);
    button.onClick = () => {
      open();
      if (change === 'reload') win.performance.timeOrigin++;
      else setHref('https://gemini.google.com/u/1/app');
    };
    await assert.rejects(sync({ modelLabel: 'Helium', expectedChatId: null, startupPage, startupTimeoutMs: 500 }),
      { message: /网页对话已变化/, submitted: false });
    assert.equal(state.opens, 1);
    assert.deepEqual(state.clicks, []);
    assert.equal(state.escapes, 0);
    assert.deepEqual(state.snapshots, []);
  }
});

test('model picker reads only the selected model after switching, without inventing levels or changing provider defaults', async () => {
  const { sync, state, root } = makePickerPage();
  assert.deepEqual((await sync()).efforts, []);
  assert.deepEqual(state.snapshots[0].models.map(m => m.label), ['Auto', 'Helium', 'Neon']);
  const checked = await sync({ modelLabel: 'Neon', reasoningEffort: 'low', inspectOnly: true });
  assert.deepEqual(checked.efforts, ['low', 'high']);
  assert.equal(state.snapshots.at(-1).current.reasoningEffort, 'high');
  assert.deepEqual(state.clicks, ['Neon']);
  state.disabled = ['中'];
  const helium = await sync({ modelLabel: 'Helium' });
  assert.deepEqual(helium.efforts, ['low', 'high']);
  assert.equal(state.snapshots.at(-1).current.reasoningEffort, 'low');
  assert.deepEqual(state.clicks, ['Neon', 'Helium']);
  assert.equal(root.childNodes.length, 0);
});

test('a concrete model with default effort permits a level change but blocks a different model before send', async () => {
  const { sync, run, button } = makePickerPage();
  const { verified } = await sync({ modelLabel: 'Helium' });
  const click = buildClickSendScript({ verifiedSelection: verified });
  button.textContent = 'Helium高';
  assert.equal(run(click).clicked, true);
  button.textContent = 'Neon高';
  assert.equal(run(click).code, 'MODEL_SELECTION_CHANGED');
});

test('explicit level clicks once, verifies a hidden low via reopened menu, and guards the final send', async () => {
  const { sync, state, run, button } = makePickerPage();
  const { verified } = await sync({ modelLabel: 'Neon', reasoningEffort: 'low' });
  assert.equal(verified.reasoningEffort, 'low');
  assert.equal(verified.currentText, 'GeminiNeon');
  assert.equal(state.opens, 3);
  await sync({ modelLabel: 'Neon', reasoningEffort: 'low' });
  assert.deepEqual(state.clicks, ['Neon', 'Low']);
  const click = buildClickSendScript({ verifiedSelection: verified, expectedChatId: 'app:chat1234' });
  button.textContent = 'Neon高';
  assert.equal(run(click).code, 'MODEL_SELECTION_CHANGED');
  button.textContent = 'GeminiHelium';
  assert.equal(run(click).code, 'MODEL_SELECTION_CHANGED');
  button.textContent = 'GeminiNeon';
  assert.ok(run(click).clicked);
  state.keepOpen = true;
  await sync({ modelLabel: 'Neon', reasoningEffort: 'high' });
  assert.deepEqual(state.clicks, ['Neon', 'Low', 'send', 'High']);
});

test('picker distinguishes missing models and unavailable levels from unreadable menus or unconfirmed clicks', async () => {
  const { sync, state, setHref } = makePickerPage();
  const missing = { code: 'UNSUPPORTED_REASONING_EFFORT', submitted: false };
  const unverified = { code: 'MODEL_SELECTION_UNVERIFIED', submitted: false };
  await assert.rejects(sync({ modelLabel: 'Carbon' }), { code: 'MODEL_UNAVAILABLE', submitted: false });
  await assert.rejects(sync({ modelLabel: 'Auto', reasoningEffort: 'low' }), missing);
  await assert.rejects(sync({ modelLabel: 'Neon', reasoningEffort: 'medium' }), missing);
  state.disabled = ['Low'];
  await assert.rejects(sync({ modelLabel: 'Neon', reasoningEffort: 'low' }), missing);
  state.disabled = [];
  state.ignoreExpand = true;
  await assert.rejects(sync({ modelLabel: 'Neon', reasoningEffort: 'low' }), unverified);
  assert.equal(state.snapshots.at(-1).current.efforts, undefined);
  state.ignoreExpand = false;
  state.ignoreLevel = true;
  await assert.rejects(sync({ modelLabel: 'Neon', reasoningEffort: 'low' }), unverified);
  state.ignoreModel = true;
  await assert.rejects(sync({ modelLabel: 'Helium' }), unverified);
  setHref('https://gemini.google.com/app/changed');
  await assert.rejects(sync({ modelLabel: 'Helium' }), unverified);
  assert.deepEqual(state.clicks, ['Neon', 'Low', 'Helium']);
});

test('picker waits for a partially rendered group and publishes only the settled choices', async () => {
  const { sync, state } = makePickerPage();
  state.levels.Neon = ['High'];
  state.onExpand = render => {
    state.onExpand = null;
    setTimeout(() => { state.levels.Neon = ['Low', 'High']; render(); }, 20);
  };
  const result = await sync({ modelLabel: 'Neon', reasoningEffort: 'low' });
  assert.deepEqual(result.efforts, ['low', 'high']);
  assert.deepEqual(state.clicks, ['Neon', 'Low']);
  assert.equal(state.snapshots.length, 1);
});

test('an empty or disabled level group stays usable by default, while an indeterminate checkmark stays unverified', async () => {
  const { sync, state, updateButton } = makePickerPage();
  state.model = 'Helium';
  updateButton();
  state.disabled = ['低', '中', '高'];
  assert.deepEqual((await sync({ modelLabel: 'Helium' })).efforts, []);
  state.levels.Helium = [];
  assert.deepEqual((await sync({ modelLabel: 'Helium' })).efforts, []);
  state.levels.Helium = ['低', '高'];
  state.disabled = [];
  state.checked.Helium = undefined;
  await assert.rejects(sync({ modelLabel: 'Helium', reasoningEffort: 'high' }), { status: 'unverified' });
  assert.deepEqual(state.clicks, []);
});

test('a newly typed draft blocks a change and a level withdrawn during a click reports the final choices', async () => {
  const { sync, state, updateButton } = makePickerPage();
  state.model = 'Neon';
  updateButton();
  const pick = { modelLabel: 'Neon', reasoningEffort: 'low' };
  state.onExpand = () => { state.page = { hasDraft: true }; };
  await assert.rejects(sync(pick), { status: 'busy', submitted: false });
  assert.deepEqual(state.clicks, []);
  state.page = {};
  state.onExpand = null;
  state.onLevelClick = () => { state.levels.Neon = ['High']; state.checked.Neon = 'High'; };
  await assert.rejects(sync(pick), { status: 'effort_missing', efforts: ['high'], submitted: false });
  assert.deepEqual(state.snapshots.at(-1).current.efforts, ['high']);
  assert.deepEqual(state.clicks, ['Low']);
});

test('picker rejects ambiguous and unrelated rows and leaves user-opened menus alone', async () => {
  const { doc, el, sync, state, open, close, run } = makePickerPage();
  doc.childNodes.push(el('button', { text: 'Sidebar', attrs: { role: 'menuitem' } }));
  assert.equal(run(buildReadModelMenuOptionsScript()).options.length, 0);
  state.model = 'Neon';
  state.levels.Neon = ['Low', 'Low', 'High', 'Unknown'];
  open();
  const read = buildThinkingLevelScript({ modelLabel: 'Neon', expand: true, select: 'low' });
  run(read);
  assert.deepEqual([...run(read).efforts], ['high']);
  assert.equal(run(buildThinkingLevelScript({ modelLabel: 'Helium', select: 'low' })).efforts, undefined);
  assert.deepEqual([...run(buildReadModelMenuOptionsScript()).options].map(m => m.label), ['Auto', 'Helium', 'Neon']);
  await assert.rejects(sync({ modelLabel: 'Helium' }), { status: 'busy' });
  close();
  state.ignoreOpen = true;
  await assert.rejects(sync({ modelLabel: 'Helium' }), { status: 'unverified' });
  assert.equal(state.escapes, 0);
  assert.deepEqual(state.clicks, []);
});

// Use the production CDP transport and adapter, including the browser-level
// create/attach/close sequence. Only the browser end of the socket is fake.
function makePickerAdapter({ isSessionBusy } = {}) {
  const page = makePickerPage();
  const temporary = makePickerPage();
  temporary.setHref('https://gemini.google.com/app');
  const bindingStore = createGeminiBindingStore({ stateFile: null });
  const href = page.win.location.href;
  bindingStore.set('bound', { chatUrl: href, tabId: 'tab' });
  const calls = [], updates = [], results = [];
  const runtime = { cdpUrl: 'http://127.0.0.1:9333' };
  const fetchImpl = async url => {
    if (url.endsWith('/json/version')) return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/browser/b' }) };
    assert.ok(url.endsWith('/json/list'), url);
    return { ok: true, json: async () => [{ id: 'tab', url: href, type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:9333/devtools/page/tab' }] };
  };
  class PickerSocket extends EventTarget {
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    send(raw) {
      const { id, method, params, sessionId } = JSON.parse(raw);
      calls.push({ method, params, sessionId });
      const respond = message => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ...message }) }));
      if (method === 'Target.createTarget') {
        temporary.state.onCreate?.();
        respond({ result: { targetId: 'temporary' } });
      } else if (method === 'Target.attachToTarget') respond({ result: { sessionId: 'probe' } });
      else if (method === 'Target.closeTarget') respond({ result: { success: true } });
      else (sessionId ? temporary : page).client.send(method, params).then(
        result => respond({ result }), error => respond({ error: { message: error.message } }),
      );
    }
    close() { this.dispatchEvent(new Event('close')); }
  }
  const adapter = createGeminiCdpLlmAdapter({ bindingStore, getRuntimeSettings: () => runtime, isSessionBusy,
    fetchImpl, WebSocketImpl: PickerSocket, modelMenuTimeoutMs: 260, readyTimeoutMs: 400, pollIntervalMs: 5,
    onModelsUpdated: models => updates.push(structuredClone(models)),
    onSelectionResult: (sid, selection, result) => results.push({ sid, selection, result }),
  });
  const resolve = async model => (await adapter.resolveModel(GEMINI_CDP_PROVIDER_ID, model)).reasoning;
  return { adapter, page, temporary, calls, updates, results, bindingStore, runtime, resolve };
}

test('native selector exposes only observed efforts, forgets withdrawn levels and models, and never sets a cross-session default', async () => {
  const { adapter, page, resolve, updates, bindingStore } = makePickerAdapter();
  const { state } = page;
  const labels = async () => (await adapter.listModels()).map(m => m.id);
  assert.deepEqual(await labels(), ['gemini-web', 'web:Auto', 'web:Helium', 'web:Neon']);
  for (const id of await labels()) assert.equal(await resolve(id), undefined);
  assert.equal(updates.length, 1);
  const neon = { model: 'web:Neon' };
  assert.deepEqual(await adapter.probeModelSelection('bound', neon), { status: 'ok', efforts: ['low', 'high'] });
  const meta = (await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, neon.model)).model.reasoning;
  assert.deepEqual(meta.efforts.map(e => e.id), ['low', 'high']);
  assert.deepEqual(meta.efforts.map(e => e.name), ['Low', 'High']);
  assert.ok(!Object.hasOwn(meta, 'defaultEffort'));
  assert.equal(await resolve('gemini-web'), undefined);
  assert.equal(await resolve('web:Helium'), undefined);
  assert.equal((await adapter.resolveModel('another', neon.model)).reasoning, undefined);
  assert.equal(bindingStore.getMeta('discoveredWebModels').models.find(m => m.selected).reasoningEffort, 'high');
  assert.deepEqual(state.clicks, ['Neon']);
  await adapter.probeModelSelection('bound', neon);
  assert.equal(updates.length, 2, 'an identical observation does not invalidate the directory again');
  state.levels.Neon = ['Low'];
  state.checked.Neon = 'Low';
  page.updateButton();
  const check = await adapter.probeModelSelection('bound', { ...neon, reasoningEffort: 'high' });
  assert.deepEqual(check, { status: 'effort_missing', efforts: ['low'] });
  assert.deepEqual((await resolve(neon.model)).efforts.map(e => e.id), ['low']);
  state.levels.Neon = null;
  assert.equal((await adapter.probeModelSelection('bound', neon)).status, 'no_levels');
  assert.equal(await resolve(neon.model), undefined);
  delete state.levels.Neon;
  state.model = 'Auto';
  page.updateButton();
  assert.equal((await adapter.probeModelSelection('bound', neon)).status, 'model_missing');
  assert.deepEqual(await labels(), ['gemini-web', 'web:Auto', 'web:Helium']);
  assert.deepEqual(updates.at(-1).map(m => m.label), ['Auto', 'Helium']);
  assert.deepEqual(state.clicks, ['Neon']);
});

test('busy, drafted or visibly active pages are protected and a failed refresh retains a clearly unverified catalog', async t => {
  const { adapter, page, runtime, resolve } = makePickerAdapter();
  const selection = { model: 'web:Helium' };
  for (const flag of ['busy', 'hasDraft', 'editing']) {
    page.state.page = { [flag]: true };
    assert.equal((await adapter.probeModelSelection('bound', selection)).status, 'busy');
    assert.equal((await adapter.refreshModelCatalog()).verified, false);
  }
  page.state.page = { hidden: false };
  assert.equal((await adapter.refreshModelCatalog({ background: true })).verified, false);
  assert.equal(page.state.opens, 0);
  assert.equal((await adapter.probeModelSelection('bound', selection)).status, 'ok');
  page.state.page = { hidden: true };
  assert.equal((await adapter.refreshModelCatalog({ background: true })).verified, true);
  assert.equal((await resolve(selection.model)).efforts.length, 3);
  page.state.ignoreOpen = true;
  const failed = await adapter.refreshModelCatalog();
  assert.equal(failed.verified, false);
  assert.equal(failed.models.length, 3);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  assert.equal(await resolve(selection.model), undefined);
  assert.equal(adapter.currentModels().find(m => m.selected).reasoningEffort, undefined);
  runtime.cdpUrl = 'http://127.0.0.1:9444';
  adapter.resetModelSource();
  assert.deepEqual(adapter.currentModels(), []);
});

test('catalog observations never transfer level support between Google account routes', async () => {
  const { adapter, page, resolve, bindingStore } = makePickerAdapter();
  assert.equal((await adapter.probeModelSelection('bound', { model: 'web:Neon' })).status, 'ok');
  assert.ok(await resolve('web:Neon'));
  page.setHref('https://gemini.google.com/u/1/app/chat1234');
  page.state.model = 'Auto';
  page.updateButton();
  page.state.page = { hidden: true };
  assert.equal((await adapter.refreshModelCatalog({ background: true })).verified, false);
  assert.ok(await resolve('web:Neon'));
  const refresh = await adapter.refreshModelCatalog();
  assert.equal(refresh.verified, true);
  assert.equal(refresh.account, '1');
  assert.equal(await resolve('web:Neon'), undefined);
  assert.equal(bindingStore.getMeta('discoveredWebModels').account, '1');
});

test('a saved level is rechecked before host validation after an idle timeout, without touching drafts or default requests', async t => {
  let stepOpen = false;
  const { adapter, page, resolve, results } = makePickerAdapter({ isSessionBusy: () => stepOpen });
  const selection = { model: 'web:Helium', reasoningEffort: 'high' };
  await adapter.probeModelSelection('bound', selection);
  const before = page.state.opens;
  assert.deepEqual((await resolve(selection.model)).efforts.map(e => e.name), ['低', '中', '高']);
  stepOpen = true;
  await adapter.recheckSelectionForStep('bound', selection);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  assert.equal(await resolve(selection.model), undefined);
  await adapter.recheckSelectionForStep('bound', { model: selection.model });
  assert.equal(page.state.opens, before);
  page.state.page = { hasDraft: true };
  await adapter.recheckSelectionForStep('bound', selection);
  assert.equal(results.at(-1).result.status, 'busy');
  assert.equal(page.state.opens, before);
  page.state.page = {};
  await adapter.recheckSelectionForStep('bound', selection);
  const { model } = await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, selection.model);
  assert.ok(model.reasoning.efforts.some(e => e.id === selection.reasoningEffort));
  assert.equal(results.at(-1).result.status, 'ok');
  assert.deepEqual(page.state.clicks, ['Helium']);
});

test('Helium low preflight can read an already expanded hidden picker without operating it or switching models', async () => {
  const { adapter, page } = makePickerAdapter();
  retainEditorFocus(page);
  page.state.model = 'Helium';
  page.updateButton();
  page.open();
  page.root.querySelector('[value="thinking_level"]').click();
  const selection = { model: 'web:Helium', reasoningEffort: 'low' };
  const signal = new AbortController().signal;
  assert.equal((await adapter.probeModelSelection('bound', selection, signal)).status, 'busy');
  assert.equal(await adapter.recheckSelectionForStep('bound', selection, signal), undefined);
  const result = await adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, selection.model, signal);
  assert.ok(result.model.reasoning.efforts.some(e => e.id === 'low'));
  assert.equal(page.state.opens, 1);
  assert.equal(page.state.toggles, 0);
  assert.equal(page.state.escapes, 0);
  assert.deepEqual(page.state.clicks, []);
});

test('Helium low survives TTL during the checked step only and an unreadable picker never implies unsupported', async t => {
  const { adapter, page, resolve } = makePickerAdapter();
  const selection = { model: 'web:Helium', reasoningEffort: 'low' };
  const signal = new AbortController().signal;
  const prepare = (signal, options) => adapter.prepareCall(GEMINI_CDP_PROVIDER_ID, selection.model, signal, options);
  await adapter.recheckSelectionForStep('bound', selection, signal);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  assert.equal(await resolve(selection.model), undefined);
  assert.deepEqual((await prepare(signal)).model.reasoning.efforts.map(e => e.id), ['low', 'medium', 'high']);
  assert.equal((await prepare(new AbortController().signal)).model.reasoning, undefined);
  assert.equal((await prepare(signal, { account: '1' })).model.reasoning, undefined);
  page.state.page = { hasDraft: true };
  for (const status of ['model_unverified', 'tab_unresponsive']) {
    if (status === 'tab_unresponsive') t.mock.method(adapter, 'probeModelSelection', async () => ({ status, message: '标签页无响应' }));
    const next = new AbortController().signal;
    const check = await adapter.recheckSelectionForStep('bound', selection, next);
    assert.equal(check.status, status);
    assert.equal(adapter.getSyncState('bound').syncStatus, status);
    await assert.rejects(prepare(next), { code: 'MODEL_SELECTION_UNVERIFIED', submitted: false });
  }
});

test('only an explicit read of the original chat can resume its tab, and identity is checked again afterwards', async () => {
  const url = 'https://gemini.google.com/u/1/app/chat1234';
  const binding = { tabId: 'original', chatUrl: url };
  const tab = { id: binding.tabId, url };
  const timeout = Object.assign(new Error('timeout'), { code: 'CDP_EVALUATE_TIMEOUT' });
  const calls = [];
  const client = { async send(method) {
    calls.push(method);
    if (method === 'Page.setWebLifecycleState') return {};
    if (calls.length === 1) throw timeout;
    return { result: { value: { ready: true, href: url.replace('/u/1/', '/u/2/') } } };
  } };
  for (const [target, wake, signal] of [[tab, false], [{ ...tab, id: 'other' }, true],
    [{ ...tab, url: url + 'changed' }, true], [{ ...tab, url: url.replace('/u/1/', '/u/2/') }, true], [tab, true, AbortSignal.abort()]]) {
    calls.length = 0;
    await assert.rejects(readReadyProbe({ client, tab: target }, { binding, wake, signal }), signal ? { name: 'AbortError' } : timeout);
    assert.deepEqual(calls, ['Runtime.evaluate']);
  }
  calls.length = 0;
  await assert.rejects(readReadyProbe({ client, tab }, { binding, wake: true }), { code: 'CHAT_ID_MISMATCH' });
  assert.deepEqual(calls, ['Runtime.evaluate', 'Page.setWebLifecycleState', 'Runtime.evaluate']);
});

test('unbound selection uses only its disposable background page and closes it even on cancellation', async () => {
  const { adapter, temporary, page, calls, resolve, bindingStore } = makePickerAdapter();
  await adapter.listModels();
  const selection = { model: 'web:Neon', reasoningEffort: 'low' };
  const result = await adapter.probeModelSelection('new', selection);
  assert.equal(result.status, 'ok');
  assert.deepEqual(temporary.state.clicks, ['Neon']);
  assert.deepEqual(page.state.clicks, []);
  assert.equal(adapter.currentModels().find(m => m.selected).label, 'Auto');
  assert.deepEqual((await resolve(selection.model)).efforts.map(e => e.id), ['low', 'high']);
  assert.ok(!bindingStore.get('new'));
  const abort = new AbortController();
  temporary.state.onCreate = () => abort.abort();
  await adapter.probeModelSelection('new', selection, abort.signal);
  assert.deepEqual(calls.filter(c => c.method.startsWith('Target.')).map(c => c.method), [
    'Target.createTarget', 'Target.attachToTarget', 'Target.closeTarget', 'Target.createTarget', 'Target.closeTarget',
  ]);
  assert.ok(calls.filter(c => c.method === 'Target.createTarget').every(c => c.params.background && c.params.url === 'https://gemini.google.com/app'));
  assert.ok(calls.filter(c => c.method === 'Target.closeTarget').every(c => c.params.targetId === 'temporary'));
  assert.ok(!calls.some(c => c.method === 'Input.insertText'));
});

test('withdrawn selection stops a real adapter stream before text insertion and reports remaining levels', async () => {
  const { adapter, page, results, calls, bindingStore } = makePickerAdapter();
  const selection = { model: 'web:Neon', reasoningEffort: 'high' };
  assert.equal((await adapter.probeModelSelection('bound', selection)).status, 'ok');
  page.state.levels.Neon = ['Low'];
  page.state.checked.Neon = 'Low';
  page.updateButton();
  for (const [config, code] of [[selection, 'UNSUPPORTED_REASONING_EFFORT'], [{ model: 'web:Carbon' }, 'MODEL_UNAVAILABLE']]) {
    const stream = adapter.stream({ ...config, sessionId: 'bound', messages: [{ role: 'user', content: [{ type: 'text', text: 'do not insert' }] }] });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.equal(chunks.at(-1).reason.failure.code, code);
    assert.equal(chunks.at(-1).reason.failure.retryable, false);
  }
  assert.equal(results[0].sid, 'bound');
  assert.deepEqual(results[0].result, { status: 'effort_missing', efforts: ['low'] });
  assert.equal(results[1].result.status, 'model_missing');
  assert.ok(!bindingStore.get('bound').pendingDelivery);
  assert.ok(!calls.some(c => c.method === 'Input.insertText' || c.params.key === 'Enter'));
  assert.deepEqual(page.state.clicks, ['Neon']);
});

test('mid-turn selection defers the latest choice without probing until the web turn is idle', async () => {
  const events = {}, checked = [];
  let active = true;
  const observer = watchModelSelections({ on: (type, fn) => { events[type] = fn; }, effect() {} }, {
    hasActiveTurn: () => active,
    probeModelSelection: async (_, selection) => { checked.push(selection); return { status: 'ok' }; },
  });
  for (const reasoningEffort of ['medium', 'high']) {
    events['session/event']({ id: 's' }, { type: 'model/selection', data: { provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon', reasoningEffort } });
  }
  observer.reconcile([{ label: 'Neon', selected: true, reasoningEfforts: ['low'] }]);
  assert.equal(observer.snapshot().s.status, 'deferred');
  assert.equal(observer.snapshot().s.reasoningEffort, 'high');
  assert.deepEqual(checked, []);
  active = false;
  observer.idle('s');
  assert.equal(observer.snapshot().s.status, 'checking');
  await new Promise(resolve => setTimeout(resolve, 230));
  assert.deepEqual(checked, [{ model: 'web:Neon', reasoningEffort: 'high' }]);
  assert.deepEqual(observer.snapshot(), {});
  observer.clearAll();
});

test('selection observer cancels superseded probes, reconciles only verified choices and cleans up per session', async () => {
  const events = {}, pending = [];
  let dispose;
  const observer = watchModelSelections({
    on: (type, fn) => { events[type] = fn; }, effect: fn => { dispose = fn(); },
  }, { probeModelSelection: (sid, selection, signal) => new Promise(resolve => pending.push({ sid, selection, signal, resolve })) });
  const select = (model, reasoningEffort, provider = GEMINI_CDP_PROVIDER_ID) => events['session/event'](
    { id: 's' }, { type: 'model/selection', data: { model, provider, reasoningEffort } },
  );
  const wait = () => new Promise(resolve => setTimeout(resolve, 230));
  select('web:Auto');
  select('web:Neon', 'high');
  assert.equal(observer.snapshot().s.status, 'checking');
  await wait();
  assert.equal(pending.length, 1);
  select('web:Helium');
  assert.equal(pending[0].signal.aborted, true);
  pending[0].resolve({ status: 'effort_missing' });
  await wait();
  assert.equal(observer.snapshot().s.model, 'web:Helium');
  pending[1].resolve({ status: 'model_missing' });
  await Promise.resolve();
  assert.equal(observer.snapshot().s.status, 'model_missing');
  observer.reconcile([{ label: 'Helium', selected: false }]);
  assert.deepEqual(observer.snapshot(), {});
  observer.reconcile([]);
  assert.equal(observer.snapshot().s.status, 'model_missing');
  observer.clear('s');
  const selection = { model: 'web:Neon', reasoningEffort: 'high' };
  observer.record('s', selection, { status: 'effort_missing', efforts: ['low'] });
  observer.reconcile([{ label: 'Neon', selected: false, reasoningEfforts: ['high'] }]);
  assert.equal(observer.snapshot().s.status, 'effort_missing');
  observer.reconcile([{ label: 'Neon', selected: true, reasoningEfforts: ['high'] }]);
  assert.deepEqual(observer.snapshot(), {});
  observer.reconcile([{ label: 'Neon', selected: true, reasoningEfforts: [] }], '1');
  assert.deepEqual(observer.snapshot(), {}, 'another account cannot invalidate a verified choice');
  observer.reconcile([{ label: 'Neon', selected: true, reasoningEfforts: [] }], '0');
  assert.equal(observer.snapshot().s.status, 'effort_missing');
  assert.deepEqual(observer.snapshot().s.efforts, []);
  observer.record('s', selection, { status: 'busy', retryWhenIdle: true });
  observer.idle('s');
  assert.equal(observer.snapshot().s.status, 'checking');
  select('web:Helium');
  select('web:Neon', undefined, 'other-provider');
  assert.deepEqual(observer.snapshot(), {});
  select('web:Neon');
  events['session/disposed']({ id: 's' });
  assert.deepEqual(observer.snapshot(), {});
  select('web:Neon');
  dispose();
  assert.deepEqual(observer.snapshot(), {});
});

test('upload failure clears only the focused empty connector, and the response reader detects drafts while waiting to upload', () => {
  for (const variant of ['empty', 'typed', 'file', 'changed', 'blurred', 'navigated']) {
    const { doc, el, run, setHref } = makeDomEnv();
    const chip = el('span', { attrs: { 'data-at-mention-chip': 'true', 'data-doc-chip-title': 'LocalMCP',
      'data-mention-tool-name': variant === 'changed' ? 'other' : 'custom_1' } });
    const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' }, children: [
      el('p', { children: [chip, textNode(variant === 'typed' ? ' my message' : ' ')] }),
    ] });
    doc.childNodes = [editor];
    if (variant === 'file') doc.childNodes.push(el('uploader-file-preview'));
    if (variant !== 'blurred') editor.focus();
    if (variant === 'navigated') setHref('https://gemini.google.com/app/another');
    const reader = run(buildReadResponseScript(0, [], [], [], 0, { inspectDraft: true, asReader: true }));
    if (variant === 'typed' || variant === 'file') assert.equal(reader(false).hasDraft, true, variant);
    const verify = run(buildVerifyComposerScript({ expectedChatId: 'app:chat1234', hasMention: true, mentionName: 'LocalMCP',
      mentionTool: 'custom_1', beforeTyping: true, clearEmptyMention: true }));
    assert.equal(verify.ok, variant === 'empty', variant);
    assert.equal(editor.childNodes.length, variant === 'empty' ? 0 : 1, variant);
  }
});

test('Quill verification preserves indentation, blank lines and joiners, and binds the tool ID through the click', () => {
  const { doc, el, run } = makeDomEnv();
  const chip = el('span', { attrs: { 'data-at-mention-chip': 'true', 'data-doc-chip-title': 'LocalMCP', 'data-mention-tool-name': 'custom_1' } });
  const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' }, children: [
    el('p', { children: [chip, textNode(' Hello')] }), el('p', { children: [el('br')] }), el('p', { text: '    👩‍💻' }),
  ] });
  doc.childNodes = [editor, el('button', { classes: ['send-button'] })];
  const opts = { hasMention: true, mentionName: 'LocalMCP', mentionTool: 'custom_1', expectedText: 'Hello\n\n    👩‍💻', requireText: true };
  assert.equal(run(buildVerifyComposerScript(opts)).ok, true);
  for (const expectedText of ['Hello 👩‍💻', 'Hello\n\n  👩‍💻', 'Hello\n\n    👩💻']) {
    assert.equal(run(buildVerifyComposerScript({ ...opts, expectedText })).code, 'INPUT_VERIFY_FAILED');
  }
  chip.setAttribute('data-mention-tool-name', 'custom_2');
  assert.equal(run(buildClickSendScript(opts)).code, 'MENTION_MISMATCH');
});

test('insertAndSendToComposer: calls beforeSubmit exactly once after verify and before submit; blocks draft, mention failure, and navigation', async () => {
  // Helper to wire a real VM DOM behind a fake CDP client
  function makeCdpHarness({ href = 'https://gemini.google.com/app/chatA1', draftText = '', withAttachment = false, mentionVisible = true, sendVisible = true, onClickSend = null } = {}) {
    const events = [];
    const env = makeDomEnv([], { href });
    const editor = env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' }, text: draftText });
    const sendBtn = env.el('button', {
      classes: ['send-button'],
      attrs: { 'aria-label': 'Send' },
      rect: sendVisible ? { width: 40, height: 40 } : { width: 0, height: 0 },
    });
    sendBtn.onClick = () => {
      events.push('click-send');
      if (typeof onClickSend === 'function') onClickSend();
    };
    const root = [editor, sendBtn];
    if (withAttachment) {
      root.push(env.el('uploader-file-preview', { attrs: { 'data-filename': 'img.png' } }));
    }
    if (mentionVisible) {
      const opt = env.el('div', { attrs: { role: 'option' }, text: 'LocalMCP' });
      opt.onClick = () => {
        events.push('click-mention');
        editor.textContent = `${editor.textContent} `;
      };
      root.push(env.el('div', { classes: ['at-mentions-v2-panel'], children: [opt] }));
    }
    env.doc.childNodes = root;

    const client = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const val = env.run(params.expression);
          return { result: { value: val } };
        }
        if (method === 'Input.insertText') {
          events.push(`insertText:${params.text.length}`);
          editor.textContent = `${editor.textContent}${params.text}`;
          return {};
        }
        if (method === 'Input.dispatchKeyEvent') {
          events.push(`key:${params.type}:${params.key}`);
          if (params.type === 'keyDown' && params.key.length === 1) {
            editor.textContent = `${editor.textContent}${params.key}`;
          }
          return {};
        }
        return {};
      },
    };
    return { env, editor, client, events };
  }

  // 1. Happy path with beforeSubmit called EXACTLY ONCE before click-send
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1' });
    let hookCalls = 0;
    const res = await insertAndSendToComposer(h.client, undefined, 'Hello V2', '', undefined, {
      pollIntervalMs: 10,
      expectedChatId: 'app:chatA1',
      onBeforeInsert: async () => { h.events.push('onBeforeInsert'); },
      beforeSubmit: async (ctx) => {
        hookCalls += 1;
        assert.equal(ctx.chatId, 'app:chatA1');
        assert.equal(ctx.text, 'Hello V2');
        h.events.push('beforeSubmit');
      },
    });
    assert.equal(res.submitted, true);
    assert.equal(res.method, 'click');
    assert.equal(res.beforeSubmitCalled, true);
    assert.equal(hookCalls, 1);
    const idxInsert = h.events.indexOf('insertText:8');
    const idxBeforeInsert = h.events.indexOf('onBeforeInsert');
    const idxHook = h.events.indexOf('beforeSubmit');
    const idxClick = h.events.indexOf('click-send');
    assert.ok(idxBeforeInsert >= 0 && idxInsert > idxBeforeInsert && idxHook > idxInsert && idxClick > idxHook, `Unexpected order: ${h.events.join(',')}`);
  }

  // 1b. Late CDP insertText timeout where the full prompt actually landed must reconcile with DOM and continue.
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1' });
    let threwOnce = false;
    const flakyClient = {
      async send(method, params, sessionId, options) {
        const res = await h.client.send(method, params, sessionId, options);
        if (method === 'Input.insertText' && String(params.text || '').length > 10 && !threwOnce) {
          threwOnce = true;
          throw new Error('CDP command "Input.insertText" timed out');
        }
        return res;
      },
    };
    const res = await insertAndSendToComposer(flakyClient, undefined, 'Recovered after late timeout', '', undefined, {
      pollIntervalMs: 10,
      expectedChatId: 'app:chatA1',
    });
    assert.equal(threwOnce, true);
    assert.equal(res.submitted, true);
    assert.equal(res.method, 'click');
  }

  // 1c. confirmSubmission fails closed when a click produces no observable new turn/URL change.
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1' });
    await assert.rejects(
      () => insertAndSendToComposer(h.client, undefined, 'No-op click', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        confirmSubmission: true,
        submitConfirmTimeoutMs: 60,
        beforeSubmit: async () => {},
      }),
      (err) => err && err.code === 'SUBMIT_UNCONFIRMED',
    );
    assert.ok(h.events.includes('click-send'));
  }

  // The DOM can show the right text while the journal still sees the old ID.
  {
    let checks = 0;
    const h = makeCdpHarness({ onClickSend: () => {
      h.editor.textContent = '';
      h.env.doc.childNodes.push(h.env.el('user-query', { text: 'Question' }));
    } });
    const result = await insertAndSendToComposer(h.client, undefined, 'Question', '', undefined, {
      expectedChatId: 'app:chatA1', confirmSubmission: true, pollIntervalMs: 5,
      onSubmissionConfirmed: () => ++checks > 1,
    });
    assert.equal(result.submitted, true);
    assert.equal(checks, 2);
    assert.equal(h.events.filter(e => e === 'click-send').length, 1);
  }

  // A hash-only change and a different question both leave the send unconfirmed.
  for (const wrongQuestion of [false, true]) {
    const h = makeCdpHarness({ onClickSend: () => {
      h.env.setHref('https://gemini.google.com/app/chatA1#only');
      h.editor.textContent = '';
      if (wrongQuestion) h.env.doc.childNodes.push(h.env.el('user-query', { text: 'different question' }));
    } });
    await assert.rejects(insertAndSendToComposer(h.client, undefined, 'Question', '', undefined, {
      expectedChatId: 'app:chatA1', confirmSubmission: true, submitConfirmTimeoutMs: 50, pollIntervalMs: 20,
    }), err => err.code === 'SUBMIT_UNCONFIRMED' && err.submitted !== false);
    assert.equal(h.events.filter(e => e === 'click-send').length, 1);
  }
  {
    const h = makeCdpHarness();
    const client = { async send(method, params) {
      const result = await h.client.send(method, params);
      return result.result?.value?.clicked ? { result: {} } : result;
    } };
    await assert.rejects(insertAndSendToComposer(client, undefined, 'Question', '', undefined, {
      expectedChatId: 'app:chatA1', confirmSubmission: true, pollIntervalMs: 5,
    }), err => err.code === 'SUBMIT_UNCONFIRMED' && err.submitted !== false);
    assert.equal(h.events.filter(e => e === 'click-send').length, 1);
  }
  {
    const h = makeCdpHarness();
    const baseline = h.env.run(buildReadyAndBaselineScript());
    await assert.rejects(insertAndSendToComposer(h.client, undefined, 'Question', '', undefined, {
      baseline, expectedChatId: 'app:chatA1', confirmSubmission: true, pollIntervalMs: 10,
      beforeSubmit: () => h.env.doc.childNodes.push(h.env.el('user-query', { text: 'intervening turn' })),
    }), err => err.code === 'WEB_TURN_CHANGED' && err.submitted === false);
    assert.equal(h.events.includes('click-send'), false);
    assert.equal(h.env.run(buildClickSendScript({ baseline, expectedText: 'Question' })).code, 'WEB_TURN_CHANGED');
  }
  {
    const h = makeCdpHarness();
    const client = { async send(method, params) {
      const result = await h.client.send(method, params);
      if (method === 'Input.insertText') h.env.doc.activeElement = h.env.el('textarea');
      return result;
    } };
    await assert.rejects(insertAndSendToComposer(client, undefined, 'a'.repeat(8001), '', undefined, {
      expectedChatId: 'app:chatA1', pollIntervalMs: 10,
    }), err => err.code === 'INPUT_NOT_FOCUSED');
    assert.equal(h.editor.textContent.length, 8000);
  }

  // 2. beforeSubmit rejection aborts submission completely
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1' });
    await assert.rejects(
      () => insertAndSendToComposer(h.client, undefined, 'Hello', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => { throw new Error('persist failed'); },
      }),
      /persist failed/,
    );
    assert.equal(h.events.includes('click-send'), false);
    assert.equal(h.events.some((e) => e.startsWith('key:keyDown:Enter')), false);
  }

  // 3. Navigation during async beforeSubmit aborts submission without click or Enter
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1' });
    await assert.rejects(
      () => insertAndSendToComposer(h.client, undefined, 'Hello', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => {
          h.env.setHref('https://gemini.google.com/app/chatOTHER');
        },
      }),
      (err) => err && err.code === 'CHAT_ID_MISMATCH' && err.submitted === false,
    );
    assert.equal(h.events.includes('click-send'), false);
    assert.equal(h.events.some((e) => e.startsWith('key:keyDown:Enter')), false);
  }

  // 4. Mention selection failure MUST NOT insert prompt, call beforeSubmit, or submit; cleans up typed @mention
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1', mentionVisible: false });
    let hookCalls = 0;
    await assert.rejects(
      () => insertAndSendToComposer(h.client, undefined, 'Secret prompt', 'LocalMCP', undefined, {
        pollIntervalMs: 10,
        mentionTimeoutMs: 40,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => { hookCalls += 1; },
      }),
      (err) => err && err.code === 'MENTION_NOT_SELECTED' && err.submitted === false,
    );
    assert.equal(hookCalls, 0);
    assert.equal(h.events.includes('insertText:13'), false);
    assert.equal(h.events.includes('click-send'), false);
    assert.equal(h.events.some((e) => e.startsWith('key:keyDown:Enter')), false);
    assert.equal(h.editor.textContent, '');
  }

  // 5. Existing text draft stops before typing/hook/send and keeps draft intact
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1', draftText: 'keep my draft' });
    let hookCalls = 0;
    await assert.rejects(
      () => insertAndSendToComposer(h.client, undefined, 'New prompt', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => { hookCalls += 1; },
      }),
      (err) => err && err.code === 'DRAFT_EXISTS' && err.submitted === false,
    );
    assert.equal(hookCalls, 0);
    assert.equal(h.editor.textContent, 'keep my draft');
    assert.equal(h.events.includes('click-send'), false);
  }

  // 6. Existing attachment blocks when allowUploadedAttachments=false, succeeds (even empty text) when true
  {
    const hBlocked = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1', withAttachment: true });
    await assert.rejects(
      () => insertAndSendToComposer(hBlocked.client, undefined, 'With file', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        allowUploadedAttachments: false,
      }),
      (err) => err && err.code === 'DRAFT_ATTACHMENTS_EXIST',
    );
    const hAllowed = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1', withAttachment: true });
    const res = await insertAndSendToComposer(hAllowed.client, undefined, '', '', undefined, {
      pollIntervalMs: 10,
      expectedChatId: 'app:chatA1',
      allowUploadedAttachments: true,
    });
    assert.equal(res.submitted, true);
  }

  // 7. Production sends (with delivery fence) refuse blind Enter fallback when no send button is ready
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1', sendVisible: false });
    await assert.rejects(
      () => insertAndSendToComposer(h.client, undefined, 'Hello', '', undefined, {
        pollIntervalMs: 10,
        sendTimeoutMs: 40,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => {
          h.env.doc.activeElement = h.env.el('button', { text: 'Wrong button' });
        },
      }),
      (err) => err && err.code === 'SEND_BUTTON_NOT_READY' && err.submitted === false,
    );
    assert.equal(h.events.some((e) => e.startsWith('key:keyDown:Enter')), false);
  }

  // 8. uploadImagesToComposer refuses upload when expectedChatId mismatches
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-dom-upload-'));
    try {
      const samplePng = path.join(tmpDir, 'sample.png');
      fs.writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      let setFilesCalled = false;
      const h = makeCdpHarness({ href: 'https://gemini.google.com/app/wrongTab' });
      const uploadClient = {
        async send(method, params) {
          if (method === 'DOM.setFileInputFiles') setFilesCalled = true;
          return h.client.send(method, params);
        },
      };
      const up = await uploadImagesToComposer(
        uploadClient,
        undefined,
        [{ path: samplePng, mediaType: 'image/png', name: 'sample.png' }],
        undefined,
        { expectedChatId: 'app:expectedTab', pollIntervalMs: 10, uploadTimeoutMs: 50 },
      );
      assert.equal(up.uploaded, false);
      assert.equal(up.items[0].status, 'chat-id-mismatch');
      assert.equal(setFilesCalled, false);
      up.cleanup();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 9. Mid-chunk navigation during chunked prompt insertion aborts before next chunk / beforeSubmit / send
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatA1' });
    let insertedChunks = 0;
    let hookCalls = 0;
    const chunkClient = {
      async send(method, params) {
        const res = await h.client.send(method, params);
        if (method === 'Input.insertText') {
          insertedChunks += 1;
          if (insertedChunks === 1) h.env.setHref('https://gemini.google.com/app/chatMOVED');
        }
        return res;
      },
    };
    const hugePrompt = 'A'.repeat(40000);
    await assert.rejects(
      () => insertAndSendToComposer(chunkClient, undefined, hugePrompt, '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => { hookCalls += 1; },
      }),
      (err) => err && err.code === 'CHAT_ID_MISMATCH' && err.submitted === false,
    );
    assert.equal(insertedChunks, 1);
    assert.equal(hookCalls, 0);
    assert.equal(h.events.includes('click-send'), false);
  }

  // 9b. Long prompts use small Input.insertText chunks with a longer CDP timeout override.
  {
    const h = makeCdpHarness({ href: 'https://gemini.google.com/app/chatBIG' });
    const chunks = [];
    const timeouts = [];
    const recordingClient = {
      async send(method, params, sessionId, options) {
        if (method === 'Input.insertText' && params.text.length > 1000) {
          chunks.push(params.text);
          timeouts.push(options && options.timeoutMs);
        }
        return h.client.send(method, params, sessionId, options);
      },
    };
    const longPrompt = 'B'.repeat(20000);
    const res = await insertAndSendToComposer(recordingClient, undefined, longPrompt, '', undefined, {
      pollIntervalMs: 10,
      expectedChatId: 'app:chatBIG',
    });
    assert.equal(res.submitted, true);
    assert.equal(chunks.length, 3);
    assert.ok(chunks.every((c) => c.length <= 8000), 'each insert chunk stays small');
    assert.equal(chunks.join(''), longPrompt);
    assert.ok(timeouts.every((ms) => ms === 30000), 'long insert uses explicit timeout override');

    // Chunk boundary inside a surrogate pair must move back one code unit.
    const h2 = makeCdpHarness({ href: 'https://gemini.google.com/app/chatSUR' });
    const emojiChunks = [];
    const emojiClient = {
      async send(method, params, sessionId, options) {
        if (method === 'Input.insertText' && params.text.length > 100) emojiChunks.push(params.text);
        return h2.client.send(method, params, sessionId, options);
      },
    };
    const emojiPrompt = `${'A'.repeat(7999)}😀${'B'.repeat(9000)}`;
    const emojiRes = await insertAndSendToComposer(emojiClient, undefined, emojiPrompt, '', undefined, {
      pollIntervalMs: 10,
      expectedChatId: 'app:chatSUR',
    });
    assert.equal(emojiRes.submitted, true);
    assert.equal(emojiChunks[0], 'A'.repeat(7999));
    assert.equal(emojiChunks.join(''), emojiPrompt);
  }

  // 10. Strict mode fails closed when pre-submit verify script returns null/undefined
  {
    let hookCalls = 0;
    const blindClient = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const expr = String(params && params.expression || '');
          if (expr.includes('scrollIntoView')) {
            return { result: { value: { ok: true, href: 'https://gemini.google.com/app/chatA1', chatId: 'app:chatA1' } } };
          }
          return { result: { value: undefined } };
        }
        return {};
      },
    };
    await assert.rejects(
      () => insertAndSendToComposer(blindClient, undefined, 'Hello', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatA1',
        beforeSubmit: async () => { hookCalls += 1; },
      }),
      (err) => err && err.code === 'PRE_SUBMIT_VERIFY_UNAVAILABLE' && err.submitted === false,
    );
    assert.equal(hookCalls, 0);
  }
});

test('expectedChatId 3-state semantics: undefined legacy, null/empty strictly blank /app (including /u/N/)', () => {
  const { doc, el, run, setHref } = makeDomEnv([], { href: 'https://gemini.google.com/u/2/app/' });
  const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
  const sendBtn = el('button', { classes: ['send-button'], attrs: { 'aria-label': 'Send' } });
  const stopBtn = el('button', { classes: ['stop-button'], attrs: { 'aria-label': 'Stop' } });
  let sendClicks = 0;
  let stopClicks = 0;
  sendBtn.onClick = () => { sendClicks += 1; };
  stopBtn.onClick = () => { stopClicks += 1; };
  doc.childNodes = [editor, sendBtn, stopBtn];

  // null / '' pass on multi-account blank /u/2/app/
  assert.equal(run(buildCheckPageChatIdScript(null)).ok, true);
  assert.equal(run(buildCheckPageChatIdScript('')).ok, true);
  assert.equal(run(buildFocusInputScript({ preserveDraft: true, expectedChatId: null })).ok, true);
  assert.equal(run(buildClickStopScript(null)).clicked, true);
  assert.equal(stopClicks, 1);

  // Navigate to a specific chat -> null / '' MUST block focus, check, verify, send, AND stop!
  setHref('https://gemini.google.com/u/2/app/existingChat9');
  assert.equal(run(buildCheckPageChatIdScript(null)).code, 'CHAT_ID_MISMATCH');
  assert.equal(run(buildCheckPageChatIdScript('')).code, 'CHAT_ID_MISMATCH');
  assert.equal(run(buildFocusInputScript({ preserveDraft: true, expectedChatId: null })).code, 'CHAT_ID_MISMATCH');
  editor.textContent = 'Hi';
  assert.equal(run(buildVerifyComposerScript({ expectedChatId: '', expectedText: 'Hi', requireText: true })).code, 'CHAT_ID_MISMATCH');
  const blockedSend = run(buildClickSendScript({ expectedChatId: null, expectedText: 'Hi', requireText: true }));
  assert.equal(blockedSend.clicked, false);
  assert.equal(blockedSend.blocked, true);
  assert.equal(blockedSend.code, 'CHAT_ID_MISMATCH');
  assert.equal(sendClicks, 0);

  const blockedStop = run(buildClickStopScript(null));
  assert.equal(blockedStop.clicked, false);
  assert.equal(blockedStop.blocked, true);
  assert.equal(blockedStop.code, 'CHAT_ID_MISMATCH');
  assert.equal(stopClicks, 1);

  // undefined keeps legacy API (allows stop/check without enforcing target)
  assert.equal(run(buildCheckPageChatIdScript(undefined)).ok, true);
  assert.equal(run(buildClickStopScript()).clicked, true);
  assert.equal(stopClicks, 2);

  // Specific chatId matches exact chat, blocks others
  assert.equal(run(buildClickStopScript('app:existingChat9')).clicked, true);
  assert.equal(stopClicks, 3);
  assert.equal(run(buildClickStopScript('app:otherChat1')).blocked, true);
  assert.equal(stopClicks, 3);

  // Non-Gemini URL blocked for null/''
  setHref('https://accounts.google.com/ServiceLogin');
  assert.equal(run(buildCheckPageChatIdScript(null)).code, 'CHAT_ID_MISMATCH');
  assert.equal(run(buildClickStopScript('')).blocked, true);
});

test('full-text verification and atomic re-verify on click block middle tampering, unexpected drafts, and prefix injection', async () => {
  const basePrompt = `${'HEAD '.repeat(20)}MIDDLE_SECRET_TOKEN_${'TAIL '.repeat(20)}`.trim();
  const tamperedPrompt = basePrompt.replace('MIDDLE_SECRET_TOKEN_', 'MIDDLE_TAMPER_TOKEN_');

  // 1. Direct script check: single middle token change MUST fail (not head+tail only!)
  {
    const { doc, el, run } = makeDomEnv([], { href: 'https://gemini.google.com/app/chatFull1' });
    const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' }, text: tamperedPrompt });
    doc.childNodes = [editor];
    const res = run(buildVerifyComposerScript({ expectedChatId: 'app:chatFull1', expectedText: basePrompt, requireText: true }));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INPUT_VERIFY_FAILED');

    // Plain text that merely looks like a mention cannot substitute for a chip.
    editor.textContent = `@LocalMCP ${basePrompt}`;
    assert.equal(
      run(buildVerifyComposerScript({ expectedChatId: 'app:chatFull1', expectedText: basePrompt, requireText: true, hasMention: true, mentionName: 'LocalMCP' })).ok,
      false,
    );
    editor.textContent = `EVIL_DRAFT ${basePrompt}`;
    assert.equal(
      run(buildVerifyComposerScript({ expectedChatId: 'app:chatFull1', expectedText: basePrompt, requireText: true, hasMention: true, mentionName: 'LocalMCP' })).code,
      'MENTION_MISMATCH',
    );
  }

  // 2. End-to-end: tampering inside beforeSubmit is caught atomically by buildClickSendScript (no click, no Enter!)
  {
    const events = [];
    const env = makeDomEnv([], { href: 'https://gemini.google.com/app/chatFull1' });
    const editor = env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
    const sendBtn = env.el('button', { classes: ['send-button'], attrs: { 'aria-label': 'Send' } });
    sendBtn.onClick = () => events.push('click-send');
    env.doc.childNodes = [editor, sendBtn];
    const client = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') return { result: { value: env.run(params.expression) } };
        if (method === 'Input.insertText') { editor.textContent += params.text; return {}; }
        if (method === 'Input.dispatchKeyEvent') { events.push(`key:${params.key}`); return {}; }
        return {};
      },
    };
    await assert.rejects(
      () => insertAndSendToComposer(client, undefined, basePrompt, '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatFull1',
        beforeSubmit: async () => {
          editor.textContent = tamperedPrompt;
        },
      }),
      (err) => err && err.code === 'INPUT_VERIFY_FAILED' && err.submitted === false,
    );
    assert.equal(events.includes('click-send'), false);
    assert.equal(events.includes('key:Enter'), false);
  }

  // 3. Attachment-only send blocks if draft text is typed during beforeSubmit
  {
    const events = [];
    const env = makeDomEnv([], { href: 'https://gemini.google.com/app/chatAtt1' });
    const editor = env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
    const sendBtn = env.el('button', { classes: ['send-button'], attrs: { 'aria-label': 'Send' } });
    const att = env.el('uploader-file-preview', { attrs: { 'data-filename': 'pic.png' } });
    sendBtn.onClick = () => events.push('click-send');
    env.doc.childNodes = [editor, sendBtn, att];
    const client = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') return { result: { value: env.run(params.expression) } };
        if (method === 'Input.dispatchKeyEvent') { events.push(`key:${params.key}`); return {}; }
        return {};
      },
    };
    await assert.rejects(
      () => insertAndSendToComposer(client, undefined, '', '', undefined, {
        pollIntervalMs: 10,
        expectedChatId: 'app:chatAtt1',
        allowUploadedAttachments: true,
        beforeSubmit: async () => {
          editor.textContent = 'user started typing draft';
        },
      }),
      (err) => err && err.code === 'DRAFT_EXISTS' && err.submitted === false,
    );
    assert.equal(events.includes('click-send'), false);
    assert.equal(events.includes('key:Enter'), false);
  }
});

test('mention failure never clears unrelated user text or another chat; uploadImagesToComposer blocks blank/nav mismatch right before setFileInputFiles', async () => {
  // 1. User types extra text during mention timeout -> MUST NOT be cleared!
  {
    const env = makeDomEnv([], { href: 'https://gemini.google.com/app' });
    const editor = env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
    const sendBtn = env.el('button', { classes: ['send-button'], attrs: { 'aria-label': 'Send' } });
    env.doc.childNodes = [editor, sendBtn];
    let typedAt = '';
    let noteAdded = false;
    const client = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const val = env.run(params.expression);
          if (!noteAdded && String(params.expression || '').includes('at-mentions-menu-redesign-panel') && typedAt === '@LocalMCP') {
            noteAdded = true;
            editor.textContent = `${editor.textContent} user note`;
          }
          return { result: { value: val } };
        }
        if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key.length === 1) {
          typedAt += params.key;
          editor.textContent += params.key;
        }
        return {};
      },
    };
    await assert.rejects(
      () => insertAndSendToComposer(client, undefined, 'Should not type', 'LocalMCP', undefined, {
        pollIntervalMs: 10,
        mentionTimeoutMs: 35,
        expectedChatId: null,
      }),
      (err) => err && err.code === 'MENTION_NOT_SELECTED',
    );
    assert.equal(editor.textContent, '@LocalMCP user note');
  }

  // 2. Navigation during mention timeout -> MUST NOT clear the other chat's composer!
  {
    const env = makeDomEnv([], { href: 'https://gemini.google.com/app' });
    const editor = env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
    env.doc.childNodes = [editor];
    const client = {
      async send(method, params) {
        if (method === 'Runtime.evaluate') {
          const val = env.run(params.expression);
          if (String(params.expression || '').includes('at-mentions-menu-redesign-panel')) {
            env.setHref('https://gemini.google.com/app/otherTab99');
          }
          return { result: { value: val } };
        }
        if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key.length === 1) {
          editor.textContent += params.key;
        }
        return {};
      },
    };
    await assert.rejects(
      () => insertAndSendToComposer(client, undefined, 'Should not type', 'LocalMCP', undefined, {
        pollIntervalMs: 10,
        mentionTimeoutMs: 35,
        expectedChatId: null,
      }),
      (err) => err && err.code === 'MENTION_NOT_SELECTED',
    );
    assert.equal(editor.textContent, '@LocalMCP');
  }

  // 3. uploadImagesToComposer blocks blank /app mismatch AND mid-step navigation right before DOM.setFileInputFiles
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-dom-upload-guard-'));
  try {
    const samplePng = path.join(tmpDir, 'sample.png');
    fs.writeFileSync(samplePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    // 3a. expectedChatId: null on /app/otherChat -> blocked before setFileInputFiles
    {
      const env = makeDomEnv([], { href: 'https://gemini.google.com/app/otherChat1' });
      let setFilesCalled = false;
      const client = {
        async send(method, params) {
          if (method === 'DOM.setFileInputFiles') setFilesCalled = true;
          if (method === 'Runtime.evaluate') return { result: { value: env.run(params.expression) } };
          return {};
        },
      };
      const up = await uploadImagesToComposer(
        client,
        undefined,
        [{ path: samplePng, mediaType: 'image/png', name: 'sample.png' }],
        undefined,
        { expectedChatId: null, pollIntervalMs: 10, uploadTimeoutMs: 50 },
      );
      assert.equal(up.uploaded, false);
      assert.equal(up.items[0].status, 'chat-id-mismatch');
      assert.equal(setFilesCalled, false);
      up.cleanup();
    }

    // 3b. Navigates away after initial check, right before DOM.setFileInputFiles -> MUST still block!
    {
      const env = makeDomEnv([], { href: 'https://gemini.google.com/app/targetChat1' });
      env.doc.childNodes = [env.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true' } })];
      let setFilesCalled = false;
      const releasedIds = [];
      const client = {
        async send(method, params) {
          if (method === 'Runtime.evaluate') {
            if (params && params.returnByValue === false) {
              return { result: { objectId: 'obj-file-1' } };
            }
            return { result: { value: env.run(params.expression) } };
          }
          if (method === 'DOM.requestNode') {
            // Simulate user switching tabs right before DOM.setFileInputFiles!
            env.setHref('https://gemini.google.com/app/switchedChat2');
            return { nodeId: 99 };
          }
          if (method === 'DOM.setFileInputFiles') {
            setFilesCalled = true;
            return {};
          }
          if (method === 'Runtime.releaseObject') {
            releasedIds.push(params.objectId);
            return {};
          }
          return {};
        },
      };
      const up = await uploadImagesToComposer(
        client,
        undefined,
        [{ path: samplePng, mediaType: 'image/png', name: 'sample.png' }],
        undefined,
        { expectedChatId: 'app:targetChat1', pollIntervalMs: 10, uploadTimeoutMs: 50 },
      );
      assert.equal(up.uploaded, false);
      assert.equal(up.items[0].status, 'chat-id-mismatch');
      assert.equal(setFilesCalled, false);
      assert.deepEqual(releasedIds, ['obj-file-1']);
      up.cleanup();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ephemeral <elicitations> widgets are excluded from response text so collapsing them on next turn never causes false history_edited', () => {
  const { doc, el, run } = makeDomEnv([]);

  const elicitationsEl = el('elicitations', {
    classes: ['lm-enabled', 'ng-star-inserted'],
    children: [
      el('p', { children: [textNode('如果刚才测试中发现了异常，或准备继续下一步：')] }),
      el('button', { children: [textNode('测试正常，整理并提交改动')] }),
    ],
  });
  const panel = el('div', {
    classes: ['markdown', 'markdown-main-panel'],
    children: [
      el('p', { children: [textNode('测试通过，链路完整且没有异常。')] }),
      el('response-element', { classes: ['no-md'], children: [elicitationsEl] }),
    ],
  });
  const turn = el('div', {
    id: 'turn-elicit-1',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u-elicit-1', children: [el('div', { classes: ['query-text'], children: [textNode('测试一下')] })] }),
      el('model-response', { id: 'r-elicit-1', children: [el('message-content', { children: [panel] })] }),
    ],
  });
  doc.childNodes = [turn];

  const whileLatestRead = run(buildReadResponseScript(0, [], [], [], 0));
  const whileLatestConv = run(buildReadConversationTurnsScript());
  const whileLatestBase = run(buildReadyAndBaselineScript());
  assert.equal(whileLatestRead.text, '测试通过，链路完整且没有异常。');
  assert.equal(whileLatestConv.turns[0].assistantText, '测试通过，链路完整且没有异常。');
  assert.equal(whileLatestBase.responseTextHeads[0], '测试通过，链路完整且没有异常。');

  // Simulate Gemini Web clearing <elicitations> to an empty comment once the next turn is submitted.
  elicitationsEl.childNodes = [];
  const afterNextTurnConv = run(buildReadConversationTurnsScript());
  const afterNextTurnBase = run(buildReadyAndBaselineScript());
  assert.equal(afterNextTurnConv.turns[0].assistantText, whileLatestRead.text);
  assert.equal(afterNextTurnBase.responseTextHeads[0], whileLatestBase.responseTextHeads[0]);
});

test('buildWatchReplyScript: busy streaming parity, no thoughts/tool UI, recycled check against earlier turns, numeric activity', () => {
  const chatUrl = 'https://gemini.google.com/u/1/app/chatwatch1';
  const makeEditor = (el) => {
    const editor = el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } });
    // Accessing composer draft text must never happen in watch_reply.
    for (const prop of ['value', 'textContent', 'innerText']) {
      Object.defineProperty(editor, prop, {
        get() { throw new Error(`watch_reply must not read composer.${prop}`); },
      });
    }
    return editor;
  };

  const { doc, el, run } = makeDomEnv([], { href: chatUrl });
  const repeated = '这是一段足够长且完全相同的历史回复内容，用于验证防闪回检测不会因为仅返回末两轮而漏检更早轮次。';
  const turn0 = el('div', {
    id: 'conv-0',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u-0', children: [el('div', { classes: ['query-text'], children: [textNode('Q0')] })] }),
      el('model-response', { id: 'r-0', children: [el('message-content', { children: [el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode(repeated)] })] })] }),
    ],
  });
  const turn1 = el('div', {
    id: 'conv-1',
    classes: ['conversation-container'],
    children: [
      el('user-query', { id: 'u-1', children: [el('div', { classes: ['query-text'], children: [textNode('Q1')] })] }),
      el('model-response', { id: 'r-1', children: [el('message-content', { children: [el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode('Unique baseline reply.')] })] })] }),
    ],
  });
  const q2 = el('user-query', {
    id: 'u-2',
    children: [
      el('div', { classes: ['query-text'], children: [textNode('Q2 with attachment')] }),
      el('user-query-file-preview', { attrs: { 'data-filename': 'note.txt' } }),
    ],
  });
  const stopBtn = el('button', { classes: ['stop-button'], attrs: { 'aria-label': 'Stop' } });
  const turn2 = el('div', {
    id: 'conv-2',
    classes: ['conversation-container'],
    children: [q2],
  });
  const editor = makeEditor(el);
  doc.childNodes = [turn0, turn1, turn2, editor, stopBtn];

  const watchOpts = { expectedChatId: 'app:chatwatch1', expectedAccountIndex: '1' };
  // Busy with NO model-response node yet must still return the verifiable user turn.
  const noResp = run(buildWatchReplyScript(watchOpts));
  assert.equal(noResp.status, 'ok');
  assert.equal(noResp.busy, true);
  assert.equal(noResp.turns.length, 2);
  // Each simulated evaluation runs in a separate VM realm, as with CDP.
  const compareTail = (watch, full) => assert.deepEqual(structuredClone(watch.turns), structuredClone(full.turns.slice(-2)));
  compareTail(noResp, run(buildReadConversationTurnsScript({ recovery: true })));
  assert.equal(noResp.turns[1].userText, 'Q2 with attachment\n[附件: note.txt]');
  assert.equal(noResp.turns[1].userAttachmentCount, 1);
  assert.equal(noResp.turns[1].assistantText, '');
  assert.equal(noResp.activity, 0);
  assert.equal('hasDraft' in noResp, false);

  // Thoughts and tool UI only: assistantText stays empty and mutating them must not change activity.
  const thoughts = el('model-thoughts', { children: [el('p', { children: [textNode('secret thought 1')] })] });
  const toolCard = el('tool-call-card', { children: [el('div', { children: [textNode('tool running')] })] });
  const r2 = el('model-response', { id: 'r-2', children: [thoughts, toolCard] });
  turn2.appendChild(r2);
  const thoughtsOnly = run(buildWatchReplyScript(watchOpts));
  assert.equal(thoughtsOnly.busy, true);
  assert.equal(thoughtsOnly.turns[1].assistantText, '');
  assert.equal(Number.isSafeInteger(thoughtsOnly.activity), true);
  thoughts.appendChild(el('p', { children: [textNode('secret thought 2'.repeat(50))] }));
  toolCard.appendChild(el('div', { children: [textNode('tool detail updated')] }));
  const thoughtsUpdated = run(buildWatchReplyScript(watchOpts));
  assert.equal(thoughtsUpdated.activity, thoughtsOnly.activity);
  assert.equal(thoughtsUpdated.turns[1].assistantText, '');

  // Streaming recycled text copied from turn 0 (outside the returned tail) must still set recycledText: true.
  const bodyPanel = el('div', { classes: ['markdown', 'markdown-main-panel'], children: [textNode(repeated)] });
  r2.appendChild(el('message-content', { children: [bodyPanel] }));
  const recycled = run(buildWatchReplyScript(watchOpts));
  const fullRecycled = run(buildReadConversationTurnsScript({ recovery: true }));
  assert.equal(recycled.turns.length, 2);
  compareTail(recycled, fullRecycled);
  assert.equal(recycled.turns[1].recycledText, true);
  assert.ok(recycled.activity > thoughtsOnly.activity);

  // Visible new reply + terminal marker matches buildReadConversationTurnsScript({ recovery: true }) identically.
  bodyPanel.textContent = 'Streaming visible answer.';
  r2.appendChild(el('response-info-line', {
    children: [el('div', { classes: ['info-content'], children: [textNode('你已停止生成')] })],
  }));
  const stopped = run(buildWatchReplyScript(watchOpts));
  const fullStopped = run(buildReadConversationTurnsScript({ recovery: true }));
  compareTail(stopped, fullStopped);
  assert.equal(stopped.turns[1].terminal, 'stopped');
  assert.equal(stopped.turns[1].assistantText, 'Streaming visible answer.\n\n[用户已停止生成]');
  assert.equal(stopped.turns[1].assistantText.includes('secret thought'), false);
  assert.equal(stopped.turns[1].assistantText.includes('tool running'), false);

  // Malformed single container with reversed reply+query must NOT falsely report ambiguous.
  const reversedEnv = makeDomEnv([], { href: chatUrl });
  reversedEnv.doc.childNodes = [
    reversedEnv.el('div', {
      id: 'conv-rev',
      classes: ['conversation-container'],
      children: [
        reversedEnv.el('model-response', { children: [reversedEnv.el('message-content', { children: [reversedEnv.el('div', { classes: ['markdown'], children: [textNode('Stray')] })] })] }),
        reversedEnv.el('user-query', { children: [reversedEnv.el('div', { classes: ['query-text'], children: [textNode('Trailing')] })] }),
      ],
    }),
    reversedEnv.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } }),
  ];
  const revWatch = reversedEnv.run(buildWatchReplyScript(watchOpts));
  assert.equal(revWatch.status, 'ok');
  compareTail(revWatch, reversedEnv.run(buildReadConversationTurnsScript({ recovery: true })));
});

test('buildWatchReplyScript: enforces read-only invariants and blocks login, navigation, editing, and duplicate IDs without leakage', () => {
  const watchOpts = { expectedChatId: 'app:chatwatch2', expectedAccountIndex: '' };
  const script = buildWatchReplyScript(watchOpts);
  assert.equal(/addEventListener|\.click\(|localStorage|sessionStorage|Symbol\.for|execCommand|composerBody|\.focus\(|scrollIntoView/.test(script), false);

  // Login redirect (accounts.google.com) leaks no turns.
  const loginEnv = makeDomEnv([], { href: 'https://accounts.google.com/ServiceLogin' });
  loginEnv.doc.childNodes = [
    loginEnv.el('div', { id: 'c0', classes: ['conversation-container'], children: [loginEnv.el('user-query', { children: [textNode('PRIVATE')] })] }),
  ];
  const loginRes = loginEnv.run(script);
  assert.equal(loginRes.status, 'needs_login');
  assert.equal(loginRes.turns, undefined);

  // Same URL but logged out with Sign in button and no editor.
  const signInEnv = makeDomEnv([], { href: 'https://gemini.google.com/app/chatwatch2' });
  signInEnv.doc.childNodes = [
    signInEnv.el('button', { text: 'Sign in' }),
    signInEnv.el('div', { id: 'c0', classes: ['conversation-container'], children: [signInEnv.el('user-query', { children: [textNode('PRIVATE')] })] }),
  ];
  assert.equal(signInEnv.run(script).status, 'needs_login');
  assert.equal(signInEnv.run(script).turns, undefined);

  // Account mismatch (/u/1/ vs default /app/) returns tab_navigated without turns.
  const acctEnv = makeDomEnv([], { href: 'https://gemini.google.com/u/1/app/chatwatch2' });
  acctEnv.doc.childNodes = [
    acctEnv.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } }),
    acctEnv.el('div', { id: 'c0', classes: ['conversation-container'], children: [acctEnv.el('user-query', { children: [textNode('OTHER_ACCT')] })] }),
  ];
  assert.equal(acctEnv.run(script).status, 'tab_navigated');
  assert.equal(acctEnv.run(script).turns, undefined);

  // Chat ID mismatch returns tab_navigated without turns.
  const navEnv = makeDomEnv([], { href: 'https://gemini.google.com/app/otherchat' });
  navEnv.doc.childNodes = [
    navEnv.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } }),
    navEnv.el('div', { id: 'c0', classes: ['conversation-container'], children: [navEnv.el('user-query', { children: [textNode('OTHER_CHAT')] })] }),
  ];
  assert.equal(navEnv.run(script).status, 'tab_navigated');
  assert.equal(navEnv.run(script).turns, undefined);

  // Editing historical query returns editing without reading or returning edit text.
  const editEnv = makeDomEnv([], { href: 'https://gemini.google.com/app/chatwatch2' });
  const editBox = editEnv.el('textarea', { text: 'PRIVATE_EDIT_DRAFT' });
  editEnv.doc.childNodes = [
    editEnv.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } }),
    editEnv.el('div', { id: 'c0', classes: ['conversation-container'], children: [editEnv.el('user-query', { children: [editBox] })] }),
  ];
  const editRes = editEnv.run(script);
  assert.equal(editRes.status, 'editing');
  assert.equal(editRes.turns, undefined);
  assert.equal(JSON.stringify(editRes).includes('PRIVATE_EDIT_DRAFT'), false);

  // Missing editor without sign-in returns unavailable without turns.
  const unreadyEnv = makeDomEnv([], { href: 'https://gemini.google.com/app/chatwatch2' });
  unreadyEnv.doc.childNodes = [
    unreadyEnv.el('div', { id: 'c0', classes: ['conversation-container'], children: [unreadyEnv.el('user-query', { children: [textNode('UNREADY')] })] }),
  ];
  assert.equal(unreadyEnv.run(script).status, 'unavailable');
  assert.equal(unreadyEnv.run(script).turns, undefined);

  // Duplicate non-provisional container IDs across distinct containers return ambiguous without turns.
  const dupEnv = makeDomEnv([], { href: 'https://gemini.google.com/app/chatwatch2' });
  dupEnv.doc.childNodes = [
    dupEnv.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } }),
    dupEnv.el('div', { id: 'dup-1', classes: ['conversation-container'], children: [dupEnv.el('user-query', { children: [textNode('Q1')] })] }),
    dupEnv.el('div', { id: 'dup-1', classes: ['conversation-container'], children: [dupEnv.el('user-query', { children: [textNode('Q2')] })] }),
  ];
  assert.equal(dupEnv.run(script).status, 'ambiguous');
  assert.equal(dupEnv.run(script).turns, undefined);

  // Fallback mode duplicate non-provisional user IDs return ambiguous.
  const dupUserEnv = makeDomEnv([], { href: 'https://gemini.google.com/app/chatwatch2' });
  dupUserEnv.doc.childNodes = [
    dupUserEnv.el('div', { classes: ['ql-editor'], attrs: { contenteditable: 'true', role: 'textbox' } }),
    dupUserEnv.el('user-query', { id: 'u-same', children: [dupUserEnv.el('div', { classes: ['query-text'], children: [textNode('Q1')] })] }),
    dupUserEnv.el('user-query', { id: 'u-same', children: [dupUserEnv.el('div', { classes: ['query-text'], children: [textNode('Q2')] })] }),
  ];
  assert.equal(dupUserEnv.run(script).status, 'ambiguous');
  assert.equal(dupUserEnv.run(script).turns, undefined);
});

test('createHistoryPort mode: watch_reply is strictly read-only, forwards watchOnly, distinguishes statuses, and releases on abort', async () => {
  const binding = { chatUrl: 'https://gemini.google.com/u/0/app/chatport1', tabId: 'tab-1' };
  const forbidden = (name) => () => { throw new Error(`forbidden managedTabs.${name}`); };
  const managedTabs = {
    observe: forbidden('observe'),
    reopened: forbidden('reopened'),
    isParked: forbidden('isParked'),
  };
  const makeHandle = (overrides = {}) => {
    let released = 0;
    const calls = [];
    const client = {
      async send(method, params) {
        calls.push({ method, params });
        if (method !== 'Runtime.evaluate') throw new Error(`unexpected CDP method: ${method}`);
        return overrides.evalResult ?? { result: { value: { status: 'ok', ready: true, needsLogin: false, editing: false, busy: true, href: binding.chatUrl, turns: [{ index: 0, containerId: 'c-0', userId: 'u-0', userText: 'hi', userPlainText: 'hi', userAttachmentCount: 0, assistantText: '' }], activity: 3 } } };
      },
    };
    return {
      tab: { id: 'tab-1', url: binding.chatUrl },
      client,
      cdpSessionId: 'sess-1',
      reconnect: forbidden('reconnect'),
      release: async () => { released += 1; },
      get released() { return released; },
      calls,
      ...overrides.handle,
    };
  };

  // Verifies acquire options { existingOnly: true, watchOnly: true, sid, preflight: false } and happy path.
  let seenOpts;
  const okHandle = makeHandle();
  const port = createHistoryPort({
    acquire: async (b, sig, opts) => { seenOpts = { b, sig, opts }; return okHandle; },
    occupied: () => false,
    pollIntervalMs: 10,
    maxWaitMs: 50,
    managedTabs,
  });
  const ok = await port('sid-1', binding, { mode: 'watch_reply' });
  assert.deepEqual(seenOpts.opts, { existingOnly: true, watchOnly: true, sid: 'sid-1', preflight: false });
  assert.equal(ok.busy, true);
  assert.equal(ok.activity, 3);
  assert.equal(ok.turns.length, 1);
  assert.equal(ok.href, undefined);
  assert.equal(okHandle.released, 1);
  assert.equal(okHandle.calls.length, 1);
  assert.equal(okHandle.calls[0].method, 'Runtime.evaluate');

  // Missing tab returns tab_not_open without touching managedTabs.isParked.
  const notOpen = createHistoryPort({ acquire: async () => null, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  assert.deepEqual(await notOpen('sid-1', binding, { mode: 'watch_reply' }), { status: 'tab_not_open' });

  // Ambiguous / duplicate tab status from acquire is forwarded cleanly without extra fields.
  const dupPort = createHistoryPort({ acquire: async () => ({ status: 'ambiguous_tab', extra: 'secret' }), occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  assert.deepEqual(await dupPort('sid-1', binding, { mode: 'watch_reply' }), { status: 'ambiguous_tab' });

  // Refuses created/resumed handles and still releases them.
  const createdHandle = makeHandle({ handle: { created: true } });
  const createdPort = createHistoryPort({ acquire: async () => createdHandle, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  assert.deepEqual(await createdPort('sid-1', binding, { mode: 'watch_reply' }), { status: 'unavailable' });
  assert.equal(createdHandle.released, 1);
  assert.equal(createdHandle.calls.length, 0);

  const resumedHandle = makeHandle({ handle: { resumedTab: true } });
  const resumedPort = createHistoryPort({ acquire: async () => resumedHandle, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  assert.deepEqual(await resumedPort('sid-1', binding, { mode: 'watch_reply' }), { status: 'unavailable' });
  assert.equal(resumedHandle.released, 1);
  assert.equal(resumedHandle.calls.length, 0);

  // Tab URL navigation / account mismatch stops before Runtime.evaluate and releases handle.
  const wrongTabHandle = makeHandle({ handle: { tab: { id: 'tab-1', url: 'https://gemini.google.com/u/1/app/chatport1' } } });
  const wrongTabPort = createHistoryPort({ acquire: async () => wrongTabHandle, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  assert.deepEqual(await wrongTabPort('sid-1', binding, { mode: 'watch_reply' }), { status: 'tab_navigated' });
  assert.equal(wrongTabHandle.released, 1);
  assert.equal(wrongTabHandle.calls.length, 0);

  // Occupied tab returns busy without evaluating page and releases handle.
  const busyHandle = makeHandle();
  const busyPort = createHistoryPort({ acquire: async () => busyHandle, occupied: () => true, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  assert.deepEqual(await busyPort('sid-1', binding, { mode: 'watch_reply' }), { status: 'busy' });
  assert.equal(busyHandle.released, 1);
  assert.equal(busyHandle.calls.length, 0);

  // Distinct failure statuses from page evaluation never leak turns/drafts/href.
  for (const [value, expectedStatus] of [
    [{ status: 'needs_login', needsLogin: true, href: 'https://accounts.google.com/', turns: [{ userText: 'LEAK' }] }, 'needs_login'],
    [{ status: 'editing', editing: true, href: binding.chatUrl, turns: [{ userText: 'LEAK' }] }, 'editing'],
    [{ status: 'ambiguous', href: binding.chatUrl, turns: [{ userText: 'LEAK' }] }, 'ambiguous'],
    [{ status: 'ok', ready: true, href: 'https://gemini.google.com/app/other', turns: [{ userText: 'LEAK' }] }, 'tab_navigated'],
    [{ status: 'unavailable', ready: false, href: binding.chatUrl }, 'unavailable'],
    [{ status: 'ok', ready: true, href: binding.chatUrl, turns: [] }, 'incomplete'],
  ]) {
    const h = makeHandle({ evalResult: { result: { value } } });
    const p = createHistoryPort({ acquire: async () => h, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
    assert.deepEqual(await p('sid-1', binding, { mode: 'watch_reply' }), { status: expectedStatus });
    assert.equal(h.released, 1);
  }

  // Already aborted signal never calls acquire.
  let acquireCalled = false;
  const aborted = AbortSignal.abort(new DOMException('cancelled', 'AbortError'));
  const abortPort = createHistoryPort({ acquire: async () => { acquireCalled = true; return makeHandle(); }, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  await assert.rejects(abortPort('sid-1', binding, { mode: 'watch_reply', signal: aborted }), { name: 'AbortError' });
  assert.equal(acquireCalled, false);

  // Abort during eval still releases handle.
  const ac = new AbortController();
  const evalAbortHandle = makeHandle({
    handle: {
      client: {
        async send() {
          ac.abort(new DOMException('cancelled mid eval', 'AbortError'));
          return { result: { value: { status: 'ok', ready: true, href: binding.chatUrl, turns: [{ index: 0 }] } } };
        },
      },
    },
  });
  const evalAbortPort = createHistoryPort({ acquire: async () => evalAbortHandle, occupied: () => false, pollIntervalMs: 10, maxWaitMs: 50, managedTabs });
  await assert.rejects(evalAbortPort('sid-1', binding, { mode: 'watch_reply', signal: ac.signal }), { name: 'AbortError' });
  assert.equal(evalAbortHandle.released, 1);

  // Abort resolving right after acquire still releases handle.
  const ac2 = new AbortController();
  const acqAbortHandle = makeHandle();
  const acqAbortPort = createHistoryPort({
    acquire: async () => {
      ac2.abort(new DOMException('cancelled after acquire', 'AbortError'));
      return acqAbortHandle;
    },
    occupied: () => false,
    pollIntervalMs: 10,
    maxWaitMs: 50,
    managedTabs,
  });
  await assert.rejects(acqAbortPort('sid-1', binding, { mode: 'watch_reply', signal: ac2.signal }), { name: 'AbortError' });
  assert.equal(acqAbortHandle.released, 1);
  assert.equal(acqAbortHandle.calls.length, 0);
});
