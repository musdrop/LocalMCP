// Gemini Web composer interaction helpers: image upload staging, native CDP file upload
// verification, @-mention chip insertion, draft/navigation guards, and chunked prompt input + send.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildCheckPageChatIdScript,
  buildCheckUploadReadyScript,
  buildClickMentionOptionScript,
  buildClickSendScript,
  buildFindImageFileInputScript,
  buildFocusInputScript,
  buildReadyAndBaselineScript,
  buildVerifyComposerScript,
} from './dom-scripts.js';
import { evalJson, extractGeminiChatId, isGeminiBlankAppUrl, sleep } from './transport.js';
import { matchesSubmittedPrompt, promptDigest } from '../sync/prompt-match.js';

const IMAGE_EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const VALID_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

function createComposerError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  err.submitted = false;
  if (extra && typeof extra === 'object') {
    if (extra.href !== undefined) err.href = extra.href;
    if (extra.chatId !== undefined) err.chatId = extra.chatId;
    if (extra.expectedChatId !== undefined) err.expectedChatId = extra.expectedChatId;
    if (extra.mention !== undefined) err.mention = extra.mention;
    if (extra.hasDraft !== undefined) err.hasDraft = extra.hasDraft;
    if (extra.hasTextDraft !== undefined) err.hasTextDraft = extra.hasTextDraft;
    if (extra.hasAttachments !== undefined) err.hasAttachments = extra.hasAttachments;
    if (extra.attachmentCount !== undefined) err.attachmentCount = extra.attachmentCount;
  }
  return err;
}

function assertNotAborted(signal) {
  if (signal && signal.aborted) {
    throw createComposerError('ABORTED', 'Aborted before submitting to Gemini composer.');
  }
}

function normalizeExpectedTarget(expectedChatId) {
  if (expectedChatId === undefined) return { enforce: false, target: '' };
  if (expectedChatId === null) return { enforce: true, target: '' };
  return { enforce: true, target: String(expectedChatId).trim() };
}

function matchesTargetUrl(href, chatId, expectedChatId) {
  const { enforce, target } = normalizeExpectedTarget(expectedChatId);
  if (!enforce) return true;
  const actualId = chatId !== undefined ? chatId : (href ? extractGeminiChatId(href) : null);
  if (target) return actualId === target;
  return Boolean(href && isGeminiBlankAppUrl(href) && actualId === null);
}

async function clearComposerAfterFailedMention(client, cdpSessionId, { mentionName = '', typedText = '', expectedChatId } = {}) {
  const cleanMention = String(mentionName || '').trim().replace(/^@+/, '');
  const expectedTyped = String(typedText || (cleanMention ? `@${cleanMention}` : '')).trim();
  if (!expectedTyped) return false;
  const { enforce, target } = normalizeExpectedTarget(expectedChatId);
  await evalJson(client, `(() => {
    const enforceExpectedChatId = ${JSON.stringify(enforce)};
    const expectedChatId = ${JSON.stringify(target)};
    const expectedTyped = ${JSON.stringify(expectedTyped)};
    const norm = (s) => String(s || '').replace(/[\\u200B-\\u200D\\uFEFF\\u00A0]/g, ' ').replace(/\\s+/g, ' ').trim();
    const href = (typeof window !== 'undefined' && window.location && window.location.href) || '';
    if (enforceExpectedChatId) {
      let chatId = null;
      let isBlank = false;
      try {
        const u = new URL(href);
        if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'gemini.google.com') {
          const appMatch = u.pathname.match(/^\\/(?:u\\/\\d+\\/)?app\\/([A-Za-z0-9_-]{4,})(?:\\/|$)/);
          const gemMatch = u.pathname.match(/^\\/(?:u\\/\\d+\\/)?gem\\/([A-Za-z0-9_-]+)\\/([A-Za-z0-9_-]{4,})(?:\\/|$)/);
          chatId = appMatch ? ('app:' + appMatch[1]) : (gemMatch ? ('gem:' + gemMatch[1] + '/' + gemMatch[2]) : null);
          isBlank = /^\\/(?:(?:u\\/\\d+\\/)?app)?\\/?$/.test(u.pathname) && chatId === null;
        }
      } catch (_) {}
      if (expectedChatId ? chatId !== expectedChatId : !isBlank) return false;
    }
    const el = document.activeElement;
    if (!el || !el.isContentEditable || el.closest?.('user-query, model-response, [data-message-author-role], nav')) return false;
    const currentNorm = norm(el.innerText || el.textContent || '');
    if (currentNorm !== norm(expectedTyped)) return false;
    const sel = typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null;
    if (sel && typeof document.createRange === 'function') {
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    try {
      if (typeof document.execCommand === 'function') {
        document.execCommand('delete', false);
      } else {
        el.textContent = '';
      }
    } catch (_) {
      el.textContent = '';
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`, cdpSessionId).catch(() => {});
}

export function prepareUploadFiles(imageItems = []) {
  const list = Array.isArray(imageItems) ? imageItems.filter(Boolean) : [];
  const uploadPaths = [];
  const normalizedItems = [];
  let stagingDir = '';

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const rawPath = String(item.path || item.hostPath || '').trim();
    if (!rawPath) {
      normalizedItems.push({ ...item, status: 'missing-path' });
      continue;
    }
    let exists = false;
    try { exists = fs.existsSync(rawPath); } catch (_) { exists = false; }
    if (!exists) {
      normalizedItems.push({ ...item, path: rawPath, status: 'file-not-found' });
      continue;
    }
    const existingExt = path.extname(rawPath).toLowerCase();
    if (VALID_IMAGE_EXTS.has(existingExt)) {
      uploadPaths.push(rawPath);
      normalizedItems.push({ ...item, path: rawPath, status: 'uploaded' });
      continue;
    }
    // Content-addressed DSH attachment objects have no file extension; stage a temporary copy
    // with a proper image extension so Chrome's <input type="file"> assigns the right MIME type.
    const nameExt = path.extname(String(item.name || '')).toLowerCase();
    const ext = VALID_IMAGE_EXTS.has(nameExt)
      ? nameExt
      : (IMAGE_EXT_BY_MIME[String(item.mimeType || '').toLowerCase()] || '.png');
    const safeBase = path.basename(String(item.name || `image-${i + 1}`), nameExt)
      .replace(/[^A-Za-z0-9._-]+/g, '_')
      .slice(0, 40) || `image-${i + 1}`;
    try {
      if (!stagingDir) {
        stagingDir = path.join(os.tmpdir(), 'localmcp-cdp-uploads', crypto.randomBytes(6).toString('hex'));
        fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        try { fs.chmodSync(stagingDir, 0o700); } catch (_) { /* ignore on platforms without POSIX modes */ }
      }
      const stagedPath = path.join(stagingDir, `${String(i + 1).padStart(2, '0')}_${safeBase}${ext}`);
      fs.copyFileSync(rawPath, stagedPath);
      try { fs.chmodSync(stagedPath, 0o600); } catch (_) { /* ignore on platforms without POSIX modes */ }
      uploadPaths.push(stagedPath);
      normalizedItems.push({ ...item, path: rawPath, status: 'uploaded' });
    } catch (_) {
      normalizedItems.push({ ...item, path: rawPath, status: 'stage-failed' });
    }
  }

  const cleanup = () => {
    if (!stagingDir) return;
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  };
  return { uploadPaths, normalizedItems, cleanup };
}

export async function uploadImagesToComposer(
  targetClient,
  targetCdpSessionId,
  imageItems,
  signal,
  { pollIntervalMs = 250, uploadTimeoutMs = 15000, expectedChatId, mentionName = '', mentionTool = '' } = {},
) {
  assertNotAborted(signal);
  const { enforce: enforceTarget } = normalizeExpectedTarget(expectedChatId);
  const { uploadPaths, normalizedItems, cleanup } = prepareUploadFiles(imageItems);
  const failed = status => ({
    uploaded: false,
    uploadedCount: 0,
    items: normalizedItems.map(it => it.status === 'uploaded' ? { ...it, status } : it),
    cleanup,
  });
  if (!uploadPaths.length || uploadPaths.length !== normalizedItems.length) return failed('batch-incomplete');
  let objectId = '';
  const policy = { mentionName, mentionTool };
  const token = crypto.randomUUID();
  const checkEmpty = async () => {
    const state = await evalJson(targetClient, buildCheckUploadReadyScript(0, policy), targetCdpSessionId);
    if (!state || !Number.isInteger(state.previewCount)) return failed('upload-failed');
    if (enforceTarget && !matchesTargetUrl(state.href, state.chatId, expectedChatId)) return failed('chat-id-mismatch');
    if (state.previewCount) return failed('draft-attachments-exist');
    if (state.occupied || state.uploading || state.inputFound === false) return failed('draft-exists');
    return null;
  };
  try {
    const blocked = await checkEmpty();
    if (blocked) return blocked;
    await targetClient.send('DOM.enable', {}, targetCdpSessionId).catch(() => {});
    await targetClient.send('DOM.getDocument', { depth: 0 }, targetCdpSessionId);
    const evalRes = await targetClient.send('Runtime.evaluate', {
      expression: buildFindImageFileInputScript(policy),
      returnByValue: false,
    }, targetCdpSessionId);
    objectId = (evalRes && evalRes.result && evalRes.result.objectId) || '';
    if (!objectId) {
      return {
        uploaded: false,
        uploadedCount: 0,
        items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'input-not-found' } : it)),
        cleanup,
      };
    }
    const reqRes = await targetClient.send('DOM.requestNode', { objectId }, targetCdpSessionId);
    const nodeId = reqRes && reqRes.nodeId;
    if (!nodeId) {
      return {
        uploaded: false,
        uploadedCount: 0,
        items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'node-not-found' } : it)),
        cleanup,
      };
    }
    const changed = await checkEmpty();
    if (changed) return changed;
    assertNotAborted(signal);
    await targetClient.send('DOM.setFileInputFiles', { nodeId, files: uploadPaths }, targetCdpSessionId);
    // Wait until Gemini Web uploader renders previews for the uploaded batch and finishes uploading
    let uploadConfirmed = false;
    const uploadDeadline = Date.now() + uploadTimeoutMs;
    while (Date.now() < uploadDeadline) {
      if (signal && signal.aborted) break;
      await sleep(Math.min(200, pollIntervalMs), signal);
      const state = await evalJson(targetClient, buildCheckUploadReadyScript(0, { ...policy, token, count: uploadPaths.length }), targetCdpSessionId).catch(() => null);
      if (enforceTarget && state && (state.href || state.chatId !== undefined) && !matchesTargetUrl(state.href, state.chatId, expectedChatId)) {
        return failed('chat-id-mismatch');
      }
      if (state?.occupied || state?.previewCount > uploadPaths.length) return failed('draft-attachments-exist');
      if (state?.ready && !state.uploading && state.previewCount === uploadPaths.length) {
        uploadConfirmed = true;
        break;
      }
    }
    if (!uploadConfirmed) {
      return {
        uploaded: false,
        uploadedCount: 0,
        items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'upload-timeout' } : it)),
        cleanup,
      };
    }
    return { uploaded: true, uploadedCount: uploadPaths.length, attachmentToken: token, items: normalizedItems, cleanup };
  } catch (_) {
    return {
      uploaded: false,
      uploadedCount: 0,
      items: normalizedItems.map((it) => (it.status === 'uploaded' ? { ...it, status: 'upload-failed' } : it)),
      cleanup,
    };
  } finally {
    if (objectId) {
      await targetClient.send('Runtime.releaseObject', { objectId }, targetCdpSessionId).catch(() => {});
    }
  }
}

export async function insertMentionChipIfAvailable(
  client,
  cdpSessionId,
  mentionName,
  signal,
  { mentionTimeoutMs = 1200, pollIntervalMs = 250, appendNewlineOnMiss = true } = {},
) {
  if (!mentionName) return { selected: false };
  const rawChars = `@${mentionName}`;
  let typedSoFar = '';
  for (let i = 0; i < rawChars.length; i += 1) {
    if (signal && signal.aborted) return { selected: false, aborted: true, typedText: typedSoFar };
    const ch = rawChars[i];
    const isAt = ch === '@';
    const isUpper = ch >= 'A' && ch <= 'Z';
    const isLower = ch >= 'a' && ch <= 'z';
    const isLetter = isUpper || isLower;
    const isDigit = ch >= '0' && ch <= '9';
    if (isAt || isLetter || isDigit) {
      const code = isAt
        ? 'Digit2'
        : (isLetter ? `Key${ch.toUpperCase()}` : `Digit${ch}`);
      const vk = isAt ? 50 : ch.toUpperCase().charCodeAt(0);
      const modifiers = (isAt || isUpper) ? 8 : 0;
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: ch,
        code,
        text: ch,
        unmodifiedText: ch,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      }, cdpSessionId);
      await client.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ch,
        code,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      }, cdpSessionId);
    } else {
      // Non-alphanumeric characters (-, _, non-ASCII, etc.): avoid bogus charCodeAt VK codes.
      await client.send('Input.insertText', { text: ch }, cdpSessionId);
    }
    typedSoFar += ch;
  }

  const deadline = Date.now() + mentionTimeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) return { selected: false, aborted: true, typedText: typedSoFar };
    await sleep(Math.min(100, pollIntervalMs), signal);
    if (signal && signal.aborted) return { selected: false, aborted: true, typedText: typedSoFar };
    const pickRes = await evalJson(client, buildClickMentionOptionScript(mentionName), cdpSessionId).catch(() => null);
    if (pickRes && pickRes.selected) {
      await sleep(Math.min(120, pollIntervalMs), signal);
      if (signal && signal.aborted) return { selected: true, text: pickRes.text, aborted: true, typedText: typedSoFar };
      return { selected: true, text: pickRes.text, tool: pickRes.tool || '' };
    }
  }
  if (appendNewlineOnMiss) {
    await client.send('Input.insertText', { text: '\n' }, cdpSessionId);
  }
  return { selected: false, typedText: typedSoFar };
}

export async function insertAndSendToComposer(
  targetClient,
  targetCdpSessionId,
  textToSend,
  mentionToAttach,
  signal,
  {
    pollIntervalMs = 250,
    mentionTimeoutMs = 1200,
    expectedChatId,
    allowUploadedAttachments = false,
    expectedAttachmentCount = allowUploadedAttachments ? 1 : 0,
    attachmentToken = '',
    baseline,
    verifiedSelection,
    prepareAttachments = null,
    beforeSubmit = null,
    onBeforeInsert = null,
    confirmSubmission = false,
    onSubmissionConfirmed = null,
    submitConfirmTimeoutMs = 6000,
    inputVerifyTimeoutMs = 800,
    sendTimeoutMs = 1000,
  } = {},
) {
  const { enforce: enforceTarget, target: cleanExpectedChatId } = normalizeExpectedTarget(expectedChatId);
  const hasBeforeSubmit = typeof beforeSubmit === 'function';
  const strictVerification = Boolean(enforceTarget || hasBeforeSubmit);
  const textStr = String(textToSend || '');
  const requireText = textStr.trim().length > 0;

  assertNotAborted(signal);

  const focusRes = await evalJson(
    targetClient,
    buildFocusInputScript({
      preserveDraft: true,
      allowUploadedAttachments: Boolean(allowUploadedAttachments),
      expectedAttachmentCount,
      attachmentToken,
      expectedChatId,
    }),
    targetCdpSessionId,
  );
  if (!focusRes || !focusRes.ok) {
    throw createComposerError(
      (focusRes && focusRes.code) || 'FOCUS_FAILED',
      (focusRes && focusRes.error) || 'Failed to focus Gemini chat input.',
      focusRes || {},
    );
  }
  if (enforceTarget && (focusRes.href || focusRes.chatId !== undefined) && !matchesTargetUrl(focusRes.href, focusRes.chatId, expectedChatId)) {
    throw createComposerError(
      'CHAT_ID_MISMATCH',
      'Gemini tab navigated away from expected chat before typing.',
      { expectedChatId: cleanExpectedChatId, chatId: focusRes.chatId, href: focusRes.href || '' },
    );
  }

  let mentionSelected = false;
  let mentionTool = '';
  if (mentionToAttach) {
    assertNotAborted(signal);
    const mentionRes = await insertMentionChipIfAvailable(
      targetClient,
      targetCdpSessionId,
      mentionToAttach,
      signal,
      {
        mentionTimeoutMs,
        pollIntervalMs,
        appendNewlineOnMiss: false,
      },
    );
    if (mentionRes && mentionRes.aborted) {
      await clearComposerAfterFailedMention(targetClient, targetCdpSessionId, {
        mentionName: mentionToAttach,
        typedText: mentionRes.typedText,
        expectedChatId,
      });
      throw createComposerError('ABORTED', 'Aborted while selecting Gemini connector.');
    }
    if (!mentionRes || !mentionRes.selected) {
      await clearComposerAfterFailedMention(targetClient, targetCdpSessionId, {
        mentionName: mentionToAttach,
        typedText: mentionRes && mentionRes.typedText,
        expectedChatId,
      });
      throw createComposerError(
        'MENTION_NOT_SELECTED',
        `未找到可用的 @${mentionToAttach}。请在 Gemini 的“关联应用”中检查当前账号的关联状态和应用名称。本轮未发送。`,
        { mention: mentionToAttach, href: focusRes.href || '', chatId: focusRes.chatId || '' },
      );
    }
    mentionSelected = true;
    mentionTool = mentionRes.tool || '';
  }

  const verification = () => ({
    expectedChatId, baseline, expectedText: textStr, requireText, allowUploadedAttachments, expectedAttachmentCount,
    attachmentToken, hasMention: mentionSelected, mentionName: mentionSelected ? mentionToAttach : '', mentionTool,
  });
  async function checkBeforeTyping(prefix = '') {
    const result = await evalJson(targetClient, buildVerifyComposerScript({ ...verification(), expectedText: prefix, requireText: !!prefix, beforeTyping: true }), targetCdpSessionId);
    if (!result?.ok) throw createComposerError(result?.code || 'PRE_SUBMIT_VERIFY_UNAVAILABLE', result?.error || '无法核对输入框，已停止输入。', result);
    if (result.mentionTool) mentionTool = result.mentionTool;
  }
  if (mentionSelected || strictVerification || confirmSubmission) await checkBeforeTyping();
  if (prepareAttachments) {
    assertNotAborted(signal);
    let batch;
    try {
      batch = await prepareAttachments({ mentionName: mentionToAttach, mentionTool });
    } catch (error) {
      if (mentionSelected && mentionTool && error?.submitted === false) {
        await evalJson(targetClient, buildVerifyComposerScript({ ...verification(), expectedText: '', requireText: false,
          beforeTyping: true, clearEmptyMention: true }), targetCdpSessionId).catch(() => {});
      }
      throw error;
    }
    allowUploadedAttachments = true;
    expectedAttachmentCount = batch.uploadedCount;
    attachmentToken = batch.attachmentToken;
    await checkBeforeTyping();
  }
  assertNotAborted(signal);
  if (typeof onBeforeInsert === 'function') {
    await onBeforeInsert({ text: textStr, mentionSelected, signal });
    assertNotAborted(signal);
    await checkBeforeTyping();
    assertNotAborted(signal);
  }

  // Large cross-model context prompts can block Quill/Angular longer than the
  // default CDP command timeout. Use smaller chunks and a generous per-command
  // timeout so a long prompt is not reported as failed while still typing.
  const INSERT_CHUNK_SIZE = 8000;
  const INSERT_COMMAND_TIMEOUT_MS = 30000;
  let insertTimeoutError = null;
  try {
    if (textStr.length > 0 && textStr.length <= INSERT_CHUNK_SIZE) {
      await targetClient.send('Input.insertText', { text: textStr }, targetCdpSessionId, { timeoutMs: INSERT_COMMAND_TIMEOUT_MS });
    } else if (textStr.length > INSERT_CHUNK_SIZE) {
      for (let off = 0; off < textStr.length;) {
        assertNotAborted(signal);
        let end = Math.min(textStr.length, off + INSERT_CHUNK_SIZE);
        // Never split a UTF-16 surrogate pair (emoji / supplementary CJK) across
        // two Input.insertText commands; that would corrupt the prompt.
        if (end < textStr.length) {
          const lastUnit = textStr.charCodeAt(end - 1);
          if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) end -= 1;
        }
        if (off > 0) {
          await checkBeforeTyping(textStr.slice(0, off));
          assertNotAborted(signal);
        }
        await targetClient.send('Input.insertText', { text: textStr.slice(off, end) }, targetCdpSessionId, { timeoutMs: INSERT_COMMAND_TIMEOUT_MS });
        off = end;
      }
    }
  } catch (err) {
    if (!/timed out/i.test(String(err && err.message || ''))) throw err;
    insertTimeoutError = err;
  }
  if (insertTimeoutError) {
    // CDP timeout only means the response was not observed in time; the
    // renderer may still have applied the whole prompt (Ack can arrive late).
    // Reconcile against the actual composer before declaring failure.
    const recoverDeadline = Date.now() + 15000;
    let recovered = false;
    while (Date.now() < recoverDeadline) {
      assertNotAborted(signal);
      await sleep(Math.min(250, pollIntervalMs), signal);
      const check = await evalJson(targetClient, buildVerifyComposerScript(verification()), targetCdpSessionId).catch(() => null);
      if (check && check.ok) { recovered = true; break; }
    }
    if (!recovered) throw insertTimeoutError;
  }
  await evalJson(targetClient, `(() => {
    const el = document.activeElement;
    if (el?.isContentEditable && !el.closest?.('user-query, model-response, [data-message-author-role]')) el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`, targetCdpSessionId).catch(() => {});

  // Pre-submit verification: page chatId, input visibility, unexpected attachments, upload state, and landed text.
  let verifyRes = null;
  const verifyDeadline = Date.now() + Math.max(0, Number(inputVerifyTimeoutMs) || 0);
  let verifyAttempt = 0;
  while (true) {
    assertNotAborted(signal);
    verifyRes = await evalJson(
      targetClient,
      buildVerifyComposerScript(verification()),
      targetCdpSessionId,
    );
    verifyAttempt += 1;
    if (!verifyRes) {
      if (strictVerification) {
        throw createComposerError(
          'PRE_SUBMIT_VERIFY_UNAVAILABLE',
          'Could not verify Gemini composer state before submit.',
          { expectedChatId: cleanExpectedChatId },
        );
      }
      break;
    }
    if (verifyRes.ok) break;
    const retryable = verifyRes.code === 'UPLOAD_IN_PROGRESS' || (verifyRes.code === 'INPUT_VERIFY_FAILED' && verifyAttempt < 2);
    if (!retryable || Date.now() >= verifyDeadline) {
      throw createComposerError(
        verifyRes.code || 'PRE_SUBMIT_VERIFY_FAILED',
        verifyRes.error || 'Gemini composer verification failed before submit.',
        verifyRes,
      );
    }
    await sleep(Math.min(120, pollIntervalMs), signal);
  }

  assertNotAborted(signal);

  let beforeSubmitCalled = false;
  if (hasBeforeSubmit) {
    beforeSubmitCalled = true;
    await beforeSubmit({
      href: (verifyRes && verifyRes.href) || (focusRes && focusRes.href) || '',
      chatId: (verifyRes && verifyRes.chatId) || (focusRes && focusRes.chatId) || null,
      text: textStr,
      mention: mentionToAttach || '',
      mentionSelected,
      hasAttachments: Boolean(verifyRes && verifyRes.hasAttachments),
      attachmentCount: Number(verifyRes && verifyRes.attachmentCount) || 0,
      signal,
    });
    assertNotAborted(signal);
    if (enforceTarget) {
      const postHookCheck = await evalJson(
        targetClient,
        buildCheckPageChatIdScript(expectedChatId),
        targetCdpSessionId,
      );
      if (!postHookCheck || !postHookCheck.ok) {
        throw createComposerError(
          (postHookCheck && postHookCheck.code) || 'CHAT_ID_MISMATCH',
          (postHookCheck && postHookCheck.error) || 'Gemini tab navigated away during beforeSubmit.',
          postHookCheck || { expectedChatId: cleanExpectedChatId },
        );
      }
    }
  }

  let preSubmitProbe = null;
  if (confirmSubmission) {
    preSubmitProbe = await evalJson(targetClient, buildReadyAndBaselineScript({ probe: true }), targetCdpSessionId).catch(() => null);
    if (!preSubmitProbe?.ready || preSubmitProbe.editing || preSubmitProbe.busy || !Number.isInteger(preSubmitProbe.userQueryCount)
      || !matchesTargetUrl(preSubmitProbe.href, undefined, expectedChatId)) {
      throw createComposerError('PRE_SUBMIT_VERIFY_UNAVAILABLE', '无法确认提交前网页会话状态，本轮未发送。');
    }
    if (baseline && (baseline.userQueryCount !== preSubmitProbe.userQueryCount
      || baseline.lastUserId !== preSubmitProbe.lastUserId || baseline.lastUserText !== preSubmitProbe.lastUserText)) {
      throw createComposerError('WEB_TURN_CHANGED', '准备发送期间网页提问已变化，请重新同步。');
    }
  }
  let clickRes = null;
  let submitMethod = '';
  const sendDeadline = Date.now() + sendTimeoutMs;
  while (Date.now() < sendDeadline) {
    assertNotAborted(signal);
    await sleep(Math.min(120, pollIntervalMs), signal);
    assertNotAborted(signal);
    clickRes = await evalJson(
      targetClient,
      buildClickSendScript({ ...verification(), baseline: preSubmitProbe || baseline, verifiedSelection }),
      targetCdpSessionId,
    );
    if ((confirmSubmission || hasBeforeSubmit) && typeof clickRes?.clicked !== 'boolean') {
      throw Object.assign(new Error('未收到发送按钮的执行结果，请检查网页，勿重复发送。'), { code: 'SUBMIT_UNCONFIRMED' });
    }
    if (clickRes && clickRes.blocked) {
      throw createComposerError(
        clickRes.code || 'SUBMIT_BLOCKED',
        clickRes.error || 'Blocked submitting to Gemini composer.',
        clickRes,
      );
    }
    if (clickRes && clickRes.clicked) {
      submitMethod = 'click';
      break;
    }
  }

  if (!clickRes || !clickRes.clicked) {
    assertNotAborted(signal);
    if (hasBeforeSubmit || confirmSubmission) {
      // Production sends have already written the delivery fence. Never use
      // a blind Enter fallback here: between the last DOM eval and keyDown
      // focus/chat can change, and a misdelivered prompt cannot be undone.
      throw createComposerError(
        'SEND_BUTTON_NOT_READY',
        'Gemini 发送按钮未在限定时间内出现或不可点击；为避免 Enter 误发到其他会话，已停止提交。',
        {
          href: clickRes ? clickRes.href : '',
          chatId: clickRes ? clickRes.chatId : null,
          verified: clickRes ? clickRes.verified : undefined,
        },
      );
    }
    if (enforceTarget && (!clickRes || !matchesTargetUrl(clickRes.href, clickRes.chatId, expectedChatId))) {
      throw createComposerError(
        'CHAT_ID_MISMATCH',
        'Refusing Enter fallback because expected Gemini chatId could not be confirmed.',
        {
          expectedChatId: cleanExpectedChatId,
          chatId: clickRes ? clickRes.chatId : null,
          href: clickRes ? clickRes.href : '',
        },
      );
    }
    if (clickRes && clickRes.verified === false) {
      throw createComposerError(
        clickRes.code || 'INPUT_VERIFY_FAILED',
        clickRes.error || 'Refusing Enter fallback because composer content could not be verified.',
        clickRes,
      );
    }
    if (clickRes && clickRes.inputFocused === false) {
      throw createComposerError(
        'INPUT_NOT_FOCUSED',
        'Refusing Enter fallback because Gemini chat input is not focused.',
        { href: clickRes.href || '', chatId: clickRes.chatId || null },
      );
    }
    await targetClient.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    }, targetCdpSessionId);
    await targetClient.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Enter',
      code: 'Enter',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    }, targetCdpSessionId);
    submitMethod = 'enter';
  }

  if (confirmSubmission) {
    const baselineCount = preSubmitProbe.userQueryCount;
    const expectedHash = promptDigest(textStr);
    const confirmDeadline = Date.now() + Math.max(500, Number(submitConfirmTimeoutMs) || 6000);
    let confirmed = false;
    while (Date.now() < confirmDeadline) {
      // From this point the page may have received the click. Never classify
      // cancellation or a disconnected renderer as a definite non-send.
      if (signal?.aborted) break;
      const probe = await evalJson(targetClient, buildReadyAndBaselineScript({ probe: true }), targetCdpSessionId).catch(() => null);
      if (probe) {
        const actualId = extractGeminiChatId(probe.href);
        const correctPage = !enforceTarget || (cleanExpectedChatId ? actualId === cleanExpectedChatId : actualId || isGeminiBlankAppUrl(probe.href));
        if (!correctPage || probe.editing || probe.userQueryCount > baselineCount + 1) break;
        if (probe.userQueryCount === baselineCount + 1 && matchesSubmittedPrompt(probe.lastUserText, expectedHash, mentionToAttach, allowUploadedAttachments, {
          plain: probe.lastUserPlainText, count: probe.lastUserAttachmentCount, expected: expectedAttachmentCount,
        })) {
          // A bound page can briefly reuse the previous question's ID. Wait
          // for the journal to accept the new one before clearing a follow-up.
          // A first send on /app can still acquire its URL during reply polling.
          const observed = onSubmissionConfirmed?.(probe);
          if (observed !== false || !cleanExpectedChatId) {
            confirmed = true;
            break;
          }
        }
      }
      await sleep(Math.min(180, pollIntervalMs), signal);
    }
    if (!confirmed) {
      const err = new Error('已点击发送，但无法核对新增提问、正文与附件，投递结果未知。请检查网页，勿重复发送。');
      err.code = 'SUBMIT_UNCONFIRMED';
      throw err;
    }
  }

  return {
    ok: true,
    submitted: true,
    method: submitMethod,
    href: (clickRes && clickRes.href) || (verifyRes && verifyRes.href) || (focusRes && focusRes.href) || '',
    chatId: (clickRes && clickRes.chatId) || (verifyRes && verifyRes.chatId) || (focusRes && focusRes.chatId) || null,
    mentionSelected,
    beforeSubmitCalled,
  };
}
