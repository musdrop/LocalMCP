// The single physical send path for a bound conversation. CDP only handles
// files, the composer and the click. The journal owns the write-ahead fence.
import { insertAndSendToComposer, uploadImagesToComposer } from '../cdp/composer.js';
import { formatImageDeliveryManifest, MAX_PROMPT_CHARS } from '../sync/envelope.js';

export async function submitBoundPrompt(turn, baseline, journal, {
  promptText, images = [], toolImages = [], followup = false, pollIntervalMs, mentionTimeoutMs,
  retryImages = [], supplement = '',
}) {
  const { client, cdpSessionId, expectedChatId, signal, mentionName } = turn;
  if (!mentionName || turn.disposed) throw new Error('无法确认连接器或目标会话。');
  if (turn.disposed || signal?.aborted) throw new Error('发送已取消，不会上传或插入内容。');
  const batch = [...toolImages, ...images, ...retryImages];
  turn.uploadedCount = 0;
  let upload;
  const checkTools = () => {
    if (followup && (turn.pendingToolCalls.length || turn.runningTools)) {
      throw Object.assign(new Error('补发期间出现新的工具调用，已停止发送。'), { code: 'TOOL_PENDING', submitted: false });
    }
  };
  // Resolve the connector before sending files to the page. A missing connector
  // must not leave a photo behind or silently downgrade to path metadata.
  const prepareAttachments = async policy => {
    checkTools();
    upload = await uploadImagesToComposer(client, cdpSessionId, batch, signal, { pollIntervalMs, expectedChatId, ...policy });
    if (upload.items.some(item => item.status === 'chat-id-mismatch')) throw new Error('上传期间网页会话发生变化。');
    if (!upload.uploaded || upload.uploadedCount !== batch.length || upload.items.some(item => item.status !== 'uploaded')) {
      throw Object.assign(new Error('无法确认全部图片均已上传，未发送正文。请检查图片文件和网页草稿。'), { code: 'ATTACHMENT_UPLOAD_FAILED', submitted: false });
    }
    turn.uploadedCount = upload.uploadedCount;
    return upload;
  };
  try {
    if (batch.length) {
      const userManifest = formatImageDeliveryManifest(images, { source: 'user-attachment', offset: toolImages.length });
      if (followup) promptText = [promptText, formatImageDeliveryManifest(toolImages), userManifest].filter(Boolean).join('\n\n');
      else if (toolImages.length || !promptText.includes(userManifest)) throw new Error('未找到本轮图片清单。');
    }
    if (supplement) promptText = [supplement, promptText].join('\n\n');
    if (turn.disposed || !promptText || promptText.length > MAX_PROMPT_CHARS) throw new Error('待发送内容为空、超出限制或会话已关闭。');
    checkTools();
    const prepareOnce = () => {
      checkTools();
      return journal.prepare(turn, promptText, baseline);
    };
    try {
      await insertAndSendToComposer(client, cdpSessionId, promptText, mentionName, signal, {
        pollIntervalMs, mentionTimeoutMs, expectedChatId, baseline, prepareAttachments: batch.length ? prepareAttachments : null,
        verifiedSelection: turn.verifiedSelection,
        // Persist the delivery fence before any text enters the composer. If
        // insertion times out after partially/fully landing, the journal keeps
        // the uncertainty fence instead of losing track of a manual send.
        onBeforeInsert: prepareOnce,
        // Final pre-click guard; prepare() is idempotent for the same attempt.
        beforeSubmit: prepareOnce,
        confirmSubmission: true,
        onSubmissionConfirmed: probe => journal.observe(turn, probe),
      });
      turn.onConnectorStatus?.('ok');
    } catch (err) {
      if (err?.code === 'MENTION_NOT_SELECTED' || err?.code === 'MENTION_MISMATCH') turn.onConnectorStatus?.('failed');
      // Deterministic pre-submit composer errors (draft, mention, verification,
      // navigation) did not click send; clear the fence we just created.
      // CDP timeouts cannot prove an action was canceled. They do not set
      // submitted=false, so the pending delivery remains available for review.
      if (err && err.submitted === false && typeof err.code === 'string' && typeof journal.cancelUnsent === 'function') {
        try { journal.cancelUnsent(turn); } catch (_) { /* best effort */ }
      }
      throw err;
    }
  } finally {
    upload?.cleanup();
  }
}
