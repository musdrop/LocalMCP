import { resumeBoundTab } from '../cdp/history.js';
import { buildClickStopScript } from '../cdp/dom-scripts.js';
import { evalJson, extractGeminiChatId, matchesGeminiAccount, sleep } from '../cdp/transport.js';
import { canRecoverReply } from '../sync/delivery.js';
import { collectSyncableMessages } from '../sync/envelope.js';
import { findBindingOwnerByChatId } from '../sync/ledger.js';
import { imageDrainReady } from './followups.js';
import { createReplyBlocks } from './reply-text.js';
import { beginPoll, discardFrame, observeReply } from './reply-wait.js';
import { computeNextPollIntervalMs } from './response-poll.js';

const MAX_TURN_RECONNECTS = 3;
const interrupted = turn => turn.disposed || turn.stoppedWaiting || turn.signal?.aborted || turn.pendingToolCalls.length;

function waitTurnTick(turn, ms) {
  const { signal, wakeResolvers } = turn;
  if (interrupted(turn)) return;
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      const index = wakeResolvers.indexOf(finish);
      if (index >= 0) wakeResolvers.splice(index, 1);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
    wakeResolvers.push(finish);
  });
}

function disconnected(turn, error) {
  if (turn.client?.isOpen?.() === false) return true;
  return /CDP connection (?:is )?closed|CDP WebSocket (?:closed|error)|Session with given id not found|Target closed|Inspected target navigated or closed/i.test(error?.message || error || '');
}

function verifyPage(turn, snap, store) {
  if (snap.href) {
    const chat = extractGeminiChatId(snap.href);
    const owner = !turn.expectedChatId && chat && findBindingOwnerByChatId(store, chat, turn.sessionId);
    if (owner || (turn.expectedChatId && (chat !== turn.expectedChatId
      || !matchesGeminiAccount(snap.href, turn.binding?.chatUrl || turn.latestHref)))) {
      const hint = owner ? `（属于会话 ${owner.alias || owner.sessionId}）` : '';
      // Do not click Stop or update the original binding on a different page.
      throw Object.assign(new Error(`检测到监听中的 Gemini 网页标签页已切换至其他对话（${snap.href}${hint}），已立即中止读取并保留原会话绑定，避免串入其他对话内容。请切回原对话后重试。`),
        { code: 'CDP_TAB_NAVIGATED', retryable: false });
    }
    turn.latestHref = snap.href;
  }
  if (snap.title) turn.latestTitle = snap.title;
  if (snap.pageError && !snap.terminal && !turn.lastText && !turn.hadToolCalls && !snap.busy) {
    throw new Error(`Gemini 网页端返回错误提示：${snap.pageError}`);
  }
  if (snap.editing) throw new Error('网页正在修改历史提问，已暂停接收。');
}

async function commitAnswer(turn, msgs, streamed, { bindingStore, journal, getDshConversationTurns }) {
  const { sessionId, lastText } = turn;
  const chatUrl = bindingStore.get(sessionId)?.chatUrl;
  if (!turn.expectedChatId || extractGeminiChatId(chatUrl) !== turn.expectedChatId) throw new Error('会话绑定已变化。');
  const syncedCount = collectSyncableMessages(msgs).length + 1;
  const dshPairCount = getDshConversationTurns
    ? ((await Promise.resolve(getDshConversationTurns(sessionId)).catch(() => [])) || []).length + 1
    : Math.ceil(syncedCount / 2);
  journal.finish(turn, {
    previousAssistantId: msgs.findLast(m => m.role === 'assistant')?.id,
    // Only the last block can prove an assistant message after a tool step.
    streamedTexts: streamed ? [streamed] : [], binding: turn.binding, chatUrl,
    tabId: turn.tab.id, title: turn.latestTitle, alias: turn.sessionAlias || turn.binding?.alias || '',
    systemHash: turn.systemHash, finalText: lastText, webTurnIdx: turn.baselineUserCount,
    containerId: turn.lastContainerId || turn.ackUserId || '', extraEntries: turn.drainedSubTurns,
    dshPairCount, syncedCount,
  });
}

export function createReplyReceiver({ bindingStore, journal, getDshConversationTurns, pollIntervalMs, reattach, sendFollowup }) {
  // Tool continuations, poll failures and pre-follow-up reads all share the
  // original turn's reconnect budget. Reattach can never start a new send.
  async function reconnect(turn, error, delay = 0) {
    if (!disconnected(turn, error) || turn.reconnectCount >= MAX_TURN_RECONNECTS || turn.disposed || turn.signal?.aborted) return false;
    turn.reconnectCount++;
    if (delay) await sleep(delay, turn.signal);
    return reattach(turn, turn.signal).catch(() => false);
  }

  // undefined returns to the loop for a retry or a pending event. null ends
  // the wait when even the final full read cannot identify the submission.
  async function readFrame(turn, checking) {
    const { wait, signal } = turn;
    let snap;
    try {
      snap = await turn.reader.read(turn.client, turn.cdpSessionId, { finalRead: checking || wait.fullRead });
      wait.evalErrors = 0;
    } catch (error) {
      discardFrame(wait);
      if (interrupted(turn)) return;
      wait.evalErrors = (wait.evalErrors || 0) + 1;
      if (error?.code === 'CDP_EVALUATE_TIMEOUT') {
        if (turn.triedResume || !await resumeBoundTab(turn, turn.binding, signal)) throw error;
        turn.triedResume = true;
      } else if (disconnected(turn, error)) {
        if (!await reconnect(turn, error, Math.min(300, pollIntervalMs))) throw error;
        wait.evalErrors = 0;
      } else if (wait.evalErrors >= 3) throw error;
      return;
    }
    if (interrupted(turn)) return;
    if (snap) verifyPage(turn, snap, bindingStore);
    if (!snap || !journal.observe(turn, snap)) {
      discardFrame(wait);
      return checking ? null : undefined;
    }
    if (snap.terminal === 'stopped' || snap.terminal === 'failed') {
      turn.webStopped = snap.terminal === 'stopped';
      throw new Error(turn.webStopped ? '网页已停止生成，请核对该轮记录。' : 'Gemini 网页生成失败，请核对该轮记录。');
    }
    if (snap.hasNew && snap.containerId) turn.lastContainerId = String(snap.containerId).trim();
    return snap;
  }

  async function* receive(turn, msgs, handoff) {
    const blocks = createReplyBlocks(turn);
    const { signal, sessionId } = turn;
    let completed = false;
    try {
      while (true) {
        if (turn.disposed || turn.stoppedWaiting || signal?.aborted) {
          if (!turn.disposed && !turn.stoppedWaiting && turn.expectedChatId && turn.phase !== 'sending') {
            await evalJson(turn.client, buildClickStopScript(turn.expectedChatId), turn.cdpSessionId).catch(() => {});
          }
          yield* blocks.close();
          const message = turn.stoppedWaiting ? '已停止等待，Gemini 网页仍可继续生成。' : turn.disposed ? 'Turn disposed.' : 'Aborted by user.';
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message, code: 'ABORTED' } } };
          return;
        }
        if (turn.pendingToolCalls.length) {
          turn.wait = null;
          if (turn.phase === 'generating') journal.advance(turn, 'tools');
          yield* blocks.tools();
          handoff();
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        const wait = turn.wait;
        const interval = computeNextPollIntervalMs({ stage: wait.stage, hasCandidate: !!wait.firstFrame,
          stableSince: turn.pendingImages.length ? wait.imageIdleSince : wait.stableSince,
          stableMs: wait.policy.stableMs, hasPendingImages: turn.pendingImages.length > 0,
          lastProgressAt: wait.lastProgressAt, deadline: wait.deadline, now: Date.now() }, { pollIntervalMs });
        await waitTurnTick(turn, interval);
        if (interrupted(turn)) continue;
        const checking = beginPoll(wait);
        const snap = await readFrame(turn, checking);
        if (interrupted(turn) || snap === undefined) continue;
        if (snap === null) break;

        const thinking = !!(typeof snap.thoughts === 'string' && snap.thoughts && snap.thoughts !== turn.lastThoughts && !blocks.textOpen);
        const frame = observeReply(wait, snap, { lastText: turn.lastText, afterTool: turn.awaitingPostToolText, thinking, checking });
        if (thinking) yield* blocks.reason(snap.thoughts);
        const wantsImages = turn.pendingImages.length > 0;
        if (wantsImages && !snap.busy && snap.hasDraft) {
          throw Object.assign(new Error('网页存在未发送草稿，已暂停补发图片。'), { code: 'DRAFT_EXISTS', submitted: false });
        }
        const imageReady = wantsImages && imageDrainReady(turn, snap, frame, thinking);
        const waitingForTools = (wantsImages && !imageReady) || turn.runningTools;
        if (checking && Date.now() >= wait.deadline && waitingForTools && !wait.firstFrame && !frame.changed && !snap.busy && !thinking) break;
        if (frame.changed) {
          yield* blocks.answer(frame.text);
          continue;
        }
        if (!frame.settled && !frame.expired && !imageReady) continue;
        if (waitingForTools) {
          if (frame.expired) break;
          if (turn.runningTools) wait.stableSince = null;
          continue;
        }
        const canDrain = imageReady || frame.settled || (turn.awaitingPostToolText && snap.hasNew && !snap.recycledText);
        if (canDrain && (wantsImages || turn.pendingInjections.length)) {
          if (yield* sendFollowup(turn, { imageReady, blocks, reconnect })) continue;
        }
        completed = frame.settled;
        break;
      }

      turn.wait = null;
      if (!completed) {
        turn.timedOut = true;
        yield* blocks.close();
        const message = canRecoverReply(bindingStore.get(sessionId))
          ? '等待 Gemini 回复超时，网页已保留。稍后可在会话面板找回回复。' : '等待 Gemini 回复超时，网页已保留。请先核对原提问，勿重复发送。';
        yield { type: 'finish', reason: { kind: 'error', failure: { message, code: 'CDP_TIMEOUT', retryable: false } } };
        return;
      }
      if (!turn.lastText) throw new Error('等待 Gemini 网页端回复超时，未捕获到新回复内容。');
      yield* blocks.close();
      await commitAnswer(turn, msgs, blocks.text, { bindingStore, journal, getDshConversationTurns });
      yield { type: 'finish', reason: { kind: 'stop' } };
    } catch (error) {
      yield* blocks.close();
      throw error;
    }
  }
  return { receive, reconnect };
}
