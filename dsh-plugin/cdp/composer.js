// Gemini Web composer interaction helpers: image upload staging, native CDP file upload
// verification, @-mention chip insertion, and chunked prompt input + send.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildCheckUploadReadyScript,
  buildClickMentionOptionScript,
  buildClickSendScript,
  buildFindImageFileInputScript,
  buildFocusInputScript,
} from './dom-scripts.js';
import { evalJson, sleep } from './transport.js';

const IMAGE_EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const VALID_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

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
  { pollIntervalMs = 250, uploadTimeoutMs = 8000 } = {},
) {
  const { uploadPaths, normalizedItems, cleanup } = prepareUploadFiles(imageItems);
  if (uploadPaths.length === 0) {
    return { uploaded: false, uploadedCount: 0, items: normalizedItems, cleanup };
  }
  let objectId = '';
  try {
    const beforeSnap = await evalJson(targetClient, buildCheckUploadReadyScript(0), targetCdpSessionId).catch(() => null);
    const prevPreviewCount = (beforeSnap && Number(beforeSnap.previewCount)) || 0;
    await targetClient.send('DOM.enable', {}, targetCdpSessionId).catch(() => {});
    await targetClient.send('DOM.getDocument', { depth: 0 }, targetCdpSessionId);
    const evalRes = await targetClient.send('Runtime.evaluate', {
      expression: buildFindImageFileInputScript(),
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
    await targetClient.send('DOM.setFileInputFiles', { nodeId, files: uploadPaths }, targetCdpSessionId);
    // Wait until Gemini Web uploader renders previews for the uploaded batch and finishes uploading
    let uploadConfirmed = false;
    const uploadDeadline = Date.now() + uploadTimeoutMs;
    while (Date.now() < uploadDeadline) {
      if (signal && signal.aborted) break;
      await sleep(Math.min(200, pollIntervalMs), signal);
      const state = await evalJson(targetClient, buildCheckUploadReadyScript(prevPreviewCount), targetCdpSessionId).catch(() => null);
      if (
        state &&
        !state.uploading &&
        (
          state.previewCount >= prevPreviewCount + uploadPaths.length ||
          (uploadPaths.length === 1 && state.ready && state.previewCount > prevPreviewCount)
        )
      ) {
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
    return { uploaded: true, uploadedCount: uploadPaths.length, items: normalizedItems, cleanup };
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
  { mentionTimeoutMs = 1200, pollIntervalMs = 250 } = {},
) {
  if (!mentionName) return { selected: false };
  const rawChars = `@${mentionName}`;
  for (let i = 0; i < rawChars.length; i += 1) {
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
  }

  const deadline = Date.now() + mentionTimeoutMs;
  while (Date.now() < deadline) {
    if (signal && signal.aborted) break;
    await sleep(Math.min(100, pollIntervalMs), signal);
    const pickRes = await evalJson(client, buildClickMentionOptionScript(mentionName), cdpSessionId).catch(() => null);
    if (pickRes && pickRes.selected) {
      await sleep(Math.min(120, pollIntervalMs), signal);
      await client.send('Input.insertText', { text: ' ' }, cdpSessionId);
      return { selected: true, text: pickRes.text };
    }
  }
  await client.send('Input.insertText', { text: '\n' }, cdpSessionId);
  return { selected: false };
}

export async function insertAndSendToComposer(
  targetClient,
  targetCdpSessionId,
  textToSend,
  mentionToAttach,
  signal,
  { pollIntervalMs = 250, mentionTimeoutMs = 1200 } = {},
) {
  const focusRes = await evalJson(targetClient, buildFocusInputScript(), targetCdpSessionId);
  if (!focusRes || !focusRes.ok) {
    throw new Error((focusRes && focusRes.error) || 'Failed to focus Gemini chat input.');
  }
  if (mentionToAttach) {
    await insertMentionChipIfAvailable(targetClient, targetCdpSessionId, mentionToAttach, signal, {
      mentionTimeoutMs,
      pollIntervalMs,
    });
  }
  const INSERT_CHUNK_SIZE = 32000;
  if (textToSend.length <= INSERT_CHUNK_SIZE) {
    await targetClient.send('Input.insertText', { text: textToSend }, targetCdpSessionId);
  } else {
    for (let off = 0; off < textToSend.length; off += INSERT_CHUNK_SIZE) {
      if (off > 0) {
        await evalJson(targetClient, `(() => {
          const el = document.activeElement;
          if (el && el.isContentEditable) {
            const sel = window.getSelection();
            if (sel) {
              const r = document.createRange();
              r.selectNodeContents(el);
              r.collapse(false);
              sel.removeAllRanges();
              sel.addRange(r);
            }
          }
          return true;
        })()`, targetCdpSessionId).catch(() => {});
      }
      await targetClient.send('Input.insertText', { text: textToSend.slice(off, off + INSERT_CHUNK_SIZE) }, targetCdpSessionId);
    }
  }
  await evalJson(targetClient, `(() => {
    const el = document.activeElement;
    if (el) el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`, targetCdpSessionId).catch(() => {});

  let clickRes = null;
  const sendDeadline = Date.now() + 1000;
  while (Date.now() < sendDeadline) {
    await sleep(Math.min(120, pollIntervalMs), signal);
    clickRes = await evalJson(targetClient, buildClickSendScript(), targetCdpSessionId);
    if (clickRes && clickRes.clicked) break;
  }
  if (!clickRes || !clickRes.clicked) {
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
  }
}
