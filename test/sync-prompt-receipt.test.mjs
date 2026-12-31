import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GEMINI_CDP_PROVIDER_ID,
  MAX_PARTIAL_CHUNKS,
  MAX_PROMPT_CHARS,
  MAX_SYNC_CHARS,
  MAX_SYNC_CHECKPOINT_CHARS,
  MAX_SYSTEM_CHARS,
  buildFollowupEnvelope,
  buildGeminiOutboundPrompt,
  extractMidTurnInjections,
  formatQueuedInjectionsPrompt,
  groupMessagesIntoLogicalTurns,
  mergeContextReceipts,
  readConfirmedContextState,
  selectUnsyncedGroups,
  stripDshPromptWrappers,
} from '../dsh-plugin/sync/envelope.js';
import { matchesSubmittedPrompt, promptDigest } from '../dsh-plugin/sync/prompt-match.js';

const msg = (id, role, content, source = undefined, extra = {}) => ({
  id,
  role,
  content: Array.isArray(content) ? content : [{ type: 'text', text: String(content) }],
  ...(source !== undefined ? { source } : {}),
  ...extra,
});

test('30k runtime notification delivers head+tail first, then actually sends the missing middle segment, then stops', () => {
  const head = 'N_HEAD_'.padEnd(16000, 'A');
  const middleMarker = 'MIDDLE_SEGMENT_MARKER_30K_PROOF';
  const mid = `${middleMarker}_`.padEnd(4000, 'M');
  const tail = '_N_TAIL'.padStart(10000, 'Z');
  const body30k = `${head}${mid}${tail}`;
  assert.equal(body30k.length, 30000);

  const binding = { chatUrl: 'https://gemini.google.com/app/partial-notice-30k' };
  const baseMsgs = [
    msg('u0', 'user', '开始任务', { kind: 'user' }),
    msg('a0', 'assistant', '已开始', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
    msg('n-30k', 'developer', body30k, { kind: 'subagent-settled', form: 'notice' }),
  ];

  // Turn 1 (injection-only): sends head+tail, does NOT include middle marker, does NOT store raw text or confirm full ID
  const t1 = buildGeminiOutboundPrompt({ messages: baseMsgs, binding, sessionAlias: 'proj' });
  assert.equal(t1.contextReceipt.deliveryKind, 'injection');
  assert.match(t1.promptText, /N_HEAD_/);
  assert.match(t1.promptText, /_N_TAIL/);
  assert.doesNotMatch(t1.promptText, new RegExp(middleMarker));
  assert.match(t1.promptText, /<dsh-notice\b[^>]*source="subagent-settled"/);
  assert.match(t1.promptText, /clipped="true"/);
  assert.doesNotMatch(t1.promptText, /<dsh-steer\b/);
  assert.doesNotMatch(t1.promptText, /并非用户本人新输入的普通对话/);
  assert.equal(t1.contextReceipt.injectionClipped, true);
  assert.ok(!t1.contextReceipt.mergedDeliveredMessageIds.includes('n-30k'));
  assert.equal(t1.contextReceipt.partialInjections.length, 1);
  assert.equal(t1.contextReceipt.partialInjections[0].id, 'n-30k');
  assert.equal(t1.contextReceipt.partialInjections[0].total, 30000);
  assert.doesNotMatch(JSON.stringify(t1.contextReceipt), /N_HEAD_|MIDDLE_SEGMENT|_N_TAIL/);

  // Empty merge (turn completed) preserves partialInjections cursor intact
  const afterT1 = mergeContextReceipts(t1.contextReceipt, {}, { assistantMessageId: 'a1' });
  assert.equal(afterT1.partialInjections.length, 1);
  assert.ok(!afterT1.mergedDeliveredMessageIds.includes('n-30k'));

  // Turn 2 (now n-30k sits in priorTurns before a1): genuinely emits the missing middle segment!
  const t2Msgs = [
    ...baseMsgs,
    msg('a1', 'assistant', '收到部分通知', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
    msg('u2', 'user', '继续处理', { kind: 'user' }),
  ];
  const t2 = buildGeminiOutboundPrompt({
    messages: t2Msgs,
    binding: { ...binding, contextReceipt: afterT1, syncLedger: { entries: [
      { origin: 'dsh', userMessageId: 'n-30k', assistantMessageIds: ['a1'] },
    ] } },
    sessionAlias: 'proj',
  });
  assert.match(t2.promptText, new RegExp(middleMarker));
  assert.match(t2.promptText, /<dsh-history>\n<developer continuation="true"/);
  const noticeRef = t1.promptText.match(/ref="([a-z0-9]+)" part="1"/)[1];
  assert.ok(t2.promptText.includes(`ref="${noticeRef}" part="2"`));
  assert.doesNotMatch(t2.promptText, /<dsh-steer\b/);
  assert.doesNotMatch(t2.promptText, /并非用户本人新输入的普通对话/);
  assert.doesNotMatch(t2.promptText, /N_HEAD_|_N_TAIL/);
  assert.ok(t2.contextReceipt.mergedDeliveredMessageIds.includes('n-30k'));
  assert.equal(t2.contextReceipt.partialInjections, undefined);

  // Turn 3: fully delivered -> zero resend!
  const afterT2 = mergeContextReceipts(t2.contextReceipt, {}, { assistantMessageId: 'a2' });
  const t3 = buildGeminiOutboundPrompt({
    messages: [
      ...t2Msgs,
      msg('a2', 'assistant', '已处理中段', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
      msg('u3', 'user', '收尾', { kind: 'user' }),
    ],
    binding: { ...binding, contextReceipt: afterT2 },
    sessionAlias: 'proj',
  });
  assert.equal(t3.promptText, '收尾');
});

test('a large real question shrinks the actual escaped system slice without crediting unseen text', () => {
  for (const filler of ['x', '&', '😀']) {
    const system = filler.repeat(1000) + 'FIRST_MISSING' + filler.repeat(24000) + 'SECOND_MISSING' + filler.repeat(4000);
    const binding = { chatUrl: 'https://gemini.google.com/app/shrink' };
    const sent = [];
    for (let i = 0; i < MAX_PARTIAL_CHUNKS; i++) {
      const human = i === 0 ? 'q'.repeat(MAX_PROMPT_CHARS - 850) : `next${i}`;
      const p = buildGeminiOutboundPrompt({ messages: [msg(`u${i}`, 'user', human, { kind: 'user' })], system, binding });
      assert.ok(p.promptText.length <= MAX_PROMPT_CHARS && p.promptText.endsWith(human));
      assert.doesNotMatch(p.promptText, /[\uD800-\uDFFF]/u);
      binding.contextReceipt = p.contextReceipt;
      sent.push(p.promptText);
      if (i === 0) {
        assert.doesNotMatch(p.promptText, /FIRST_MISSING|SECOND_MISSING/);
        assert.ok(p.contextReceipt.systemPartial.next < 850);
        assert.ok(p.contextReceipt.systemPartial.end > system.length - 850);
      }
      if (p.contextReceipt.systemFullConfirmed) break;
    }
    assert.equal(binding.contextReceipt.systemFullConfirmed, true);
    assert.equal(sent.join('').split('FIRST_MISSING').length, 2);
    assert.equal(sent.join('').split('SECOND_MISSING').length, 2);
  }
});

test('an oversized runtime notice first seen in history also delivers its middle on subsequent user turns', () => {
  const binding = { chatUrl: 'https://gemini.google.com/app/prior' };
  const messages = [msg('notice', 'developer', 'A'.repeat(9000) + 'IN_THE_MIDDLE' + 'B'.repeat(9000), { kind: 'agent-message', form: 'notice' }),
    msg('u1', 'user', 'continue', { kind: 'user' })];
  const first = buildGeminiOutboundPrompt({ messages, binding });
  assert.ok(first.contextReceipt.partialInjections?.some(p => p.id === 'notice'));
  assert.doesNotMatch(first.promptText, /IN_THE_MIDDLE/);
  binding.contextReceipt = first.contextReceipt;
  messages.push(msg('a1', 'assistant', 'done', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID }), msg('u2', 'user', 'next', { kind: 'user' }));
  const second = buildGeminiOutboundPrompt({ messages, binding });
  assert.match(second.promptText, /IN_THE_MIDDLE/);
  assert.ok(second.contextReceipt.mergedDeliveredMessageIds.includes('notice'));
  assert.equal(second.contextReceipt.partialInjections, undefined);
});

test('escaped notifications make progress within both the request and history budgets', () => {
  const notice = '&'.repeat(9000) + 'IN_THE_MIDDLE' + '&'.repeat(9000);
  const binding = { chatUrl: 'https://gemini.google.com/app/escaped' };
  const messages = [msg('n', 'developer', notice, { kind: 'agent-message', form: 'notice' })];
  let sent = '';
  for (let i = 0; i < MAX_PARTIAL_CHUNKS; i++) {
    messages.push(msg(`u${i}`, 'user', `question${i}`, { kind: 'user' }));
    const p = buildGeminiOutboundPrompt({ messages, binding });
    assert.ok(p.promptText.length <= MAX_SYNC_CHARS + 20);
    assert.ok(!p.contextReceipt.omittedSyncMessageIds.includes('n'));
    sent += p.promptText;
    binding.contextReceipt = p.contextReceipt;
    messages.push(msg(`a${i}`, 'assistant', 'ok', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID }));
  }
  assert.ok(binding.contextReceipt.mergedDeliveredMessageIds.includes('n'));
  assert.equal(sent.split('IN_THE_MIDDLE').length, 2);
  assert.equal(sent.split('&amp;').length - 1, 18000);

  const huge = msg('large', 'user', '&'.repeat(30000), { kind: 'agent-message', form: 'notice' });
  const p = buildGeminiOutboundPrompt({ messages: [huge], binding: null, sessionAlias: 'test' });
  assert.ok(p.promptText.length <= MAX_PROMPT_CHARS);
  assert.equal(p.contextReceipt.partialInjections[0].id, 'large');
  assert.equal(p.contextReceipt.mergedDeliveredMessageIds.includes('large'), false);
  const q = buildGeminiOutboundPrompt({ messages: [huge], binding: { ...binding, contextReceipt: p.contextReceipt } });
  assert.equal(q.contextReceipt.partialInjections, undefined);
  assert.equal((p.promptText + q.promptText).split('&amp;').length - 1, 30000);
});

test('a notice sends its attachment references once and continues only the missing prose', () => {
  const item = { id: 'notice', role: 'developer', kind: 'notice', plainText: 'a'.repeat(18000) + '<middle>&' + 'b'.repeat(36000),
    files: [{ name: 'file&note' }], images: [{ name: 'preview' }] };
  const first = buildFollowupEnvelope(null, [item]);
  assert.match(first.promptText, /<gap\/>/);
  assert.match(first.promptText, /<dsh-file name="file&amp;note"\/>/);
  assert.match(first.promptText, /<dsh-image name="preview"\/>/);
  const second = buildFollowupEnvelope(first.contextReceipt, [item]);
  const third = buildFollowupEnvelope(second.contextReceipt, [item]);
  assert.match(second.promptText, /part="2".*&lt;middle&gt;&amp;/);
  assert.match(third.promptText, /part="3"/);
  assert.equal(/<dsh-(?:file|image)\b/.test(second.promptText + third.promptText), false);
  assert.equal(third.contextReceipt.partialInjections, undefined);
  assert.ok(third.contextReceipt.mergedDeliveredMessageIds.includes(item.id));
});

test('30k notice via buildFollowupEnvelope and piggyback completes middle segment and respects MAX_PARTIAL_CHUNKS bound', () => {
  const head = 'F_HEAD_'.padEnd(16000, 'H');
  const marker = 'FOLLOWUP_MID_30K_UNIQUE';
  const mid = `${marker}_`.padEnd(4000, 'B');
  const tail = '_F_TAIL'.padStart(10000, 'T');
  const item = {
    id: 'f-30k',
    role: 'developer',
    kind: 'notice',
    sourceKind: 'subagent-settled',
    isHumanUser: false,
    text: `${head}${mid}${tail}`,
  };

  const f1 = buildFollowupEnvelope(null, [item]);
  assert.match(f1.promptText, /F_HEAD_/);
  assert.doesNotMatch(f1.promptText, new RegExp(marker));
  assert.ok(!f1.contextReceipt.mergedDeliveredMessageIds.includes('f-30k'));
  assert.equal(f1.contextReceipt.partialInjections.length, 1);

  const f2 = buildFollowupEnvelope(f1.contextReceipt, [item]);
  assert.match(f2.promptText, new RegExp(marker));
  assert.match(f2.promptText, /<dsh-notice\b/);
  assert.match(f2.promptText, /continuation="true"/);
  assert.doesNotMatch(f2.promptText, /<dsh-steer\b/);
  assert.doesNotMatch(f2.promptText, /并非用户本人新输入的普通对话/);
  assert.ok(f2.contextReceipt.mergedDeliveredMessageIds.includes('f-30k'));
  assert.equal(f2.contextReceipt.partialInjections, undefined);

  // Huge 120k notice stops strictly at MAX_PARTIAL_CHUNKS without infinite resend or false full confirmation
  const huge120k = `H_${'X'.repeat(119996)}_T`;
  const hugeItem = { id: 'h-120k', role: 'developer', kind: 'notice', isHumanUser: false, text: huge120k };
  let receipt = null;
  for (let step = 1; step <= MAX_PARTIAL_CHUNKS; step += 1) {
    const res = buildFollowupEnvelope(receipt, [hugeItem]);
    receipt = res.contextReceipt;
    assert.ok(!receipt.mergedDeliveredMessageIds.includes('h-120k'));
    if (step < MAX_PARTIAL_CHUNKS) {
      assert.equal(receipt.partialInjections.length, 1);
      assert.equal(receipt.partialInjections[0].steps, step);
    } else {
      assert.equal(receipt.partialInjections, undefined);
      assert.ok(receipt.mergedClippedMessageIds.includes('h-120k'));
    }
  }
  const state = readConfirmedContextState({ contextReceipt: receipt });
  assert.equal(state.confirmedMessageIds.has('h-120k'), false);
  assert.equal(state.clippedMessageIds.has('h-120k'), true);
});

test('30k system prompt delivers head+tail then missing middle segment, keeps systemHash honest until complete, and survives shed', () => {
  const head = 'SYS_HEAD_'.padEnd(16000, 'S');
  const midMarker = 'SYS_MIDDLE_RULE_30K';
  const mid = `${midMarker}_`.padEnd(4000, 'R');
  const tail = '_SYS_TAIL'.padStart(10000, 'E');
  const sys30k = `${head}${mid}${tail}`;
  assert.equal(sys30k.length, 30000);
  const binding = { chatUrl: 'https://gemini.google.com/app/sys-30k' };

  // Turn 1: head+tail only, systemFullConfirmed=false, systemHash NOT falsely set
  const s1 = buildGeminiOutboundPrompt({
    messages: [msg('u1', 'user', '第一轮', { kind: 'user' })],
    system: sys30k,
    binding,
    sessionAlias: 'proj',
  });
  assert.ok(MAX_SYSTEM_CHARS === 24000);
  assert.match(s1.promptText, /SYS_HEAD_/);
  assert.match(s1.promptText, /_SYS_TAIL/);
  assert.doesNotMatch(s1.promptText, new RegExp(midMarker));
  assert.match(s1.promptText, /<dsh-system\b(?=[^>]*\bmode="full")(?=[^>]*\bref="[^"]+")(?=[^>]*\bpart="[^"]+")[^>]*>/);
  assert.match(s1.promptText, /<gap\s*\/>/);
  const s1Ref = s1.promptText.match(/<dsh-system\b[^>]*\bref="([^"]+)"/)?.[1];
  assert.ok(s1Ref);
  assert.equal(s1.contextReceipt.systemClipped, true);
  assert.equal(s1.contextReceipt.systemFullConfirmed, false);
  assert.equal(s1.systemHash, '');
  assert.ok(s1.contextReceipt.systemPartial);
  assert.doesNotMatch(JSON.stringify(s1.contextReceipt), /SYS_HEAD_|SYS_MIDDLE_RULE/);

  // Turn 2: huge user sheds system continuation -> systemPartial preserved untouched
  const afterS1 = mergeContextReceipts(s1.contextReceipt, {}, { assistantMessageId: 'a1' });
  const s2Shed = buildGeminiOutboundPrompt({
    messages: [
      msg('u1', 'user', '第一轮', { kind: 'user' }),
      msg('a1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
      msg('u2-huge', 'user', 'U'.repeat(MAX_PROMPT_CHARS - 20), { kind: 'user' }),
    ],
    system: sys30k,
    binding: { ...binding, contextReceipt: afterS1 },
    sessionAlias: 'proj',
  });
  assert.equal(s2Shed.contextReceipt.systemShed, true);
  assert.deepEqual(s2Shed.contextReceipt.systemPartial, afterS1.systemPartial);

  // Turn 3: normal user delivers the missing middle segment and promotes systemHash to full!
  const afterS2 = mergeContextReceipts(s2Shed.contextReceipt, {}, { assistantMessageId: 'a2' });
  const s3 = buildGeminiOutboundPrompt({
    messages: [
      msg('u1', 'user', '第一轮', { kind: 'user' }),
      msg('a1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
      msg('u3', 'user', '第三轮', { kind: 'user' }),
    ],
    system: sys30k,
    binding: { ...binding, contextReceipt: afterS2 },
    sessionAlias: 'proj',
  });
  assert.match(s3.promptText, new RegExp(midMarker));
  assert.match(s3.promptText, /<dsh-system\b(?=[^>]*\bmode="continue")(?=[^>]*\bref="[^"]+")(?=[^>]*\bpart="[^"]+")[^>]*>/);
  assert.equal(s3.promptText.match(/<dsh-system\b[^>]*\bref="([^"]+)"/)?.[1], s1Ref);
  assert.equal(s3.contextReceipt.systemFullConfirmed, true);
  assert.equal(s3.contextReceipt.systemDeliveryStatus, 'full');
  assert.equal(s3.contextReceipt.systemPartial, undefined);
  assert.ok(s3.systemHash);

  // Turn 4: complete -> zero resend
  const s4 = buildGeminiOutboundPrompt({
    messages: [
      msg('u1', 'user', '第一轮', { kind: 'user' }),
      msg('a1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
      msg('u3', 'user', '第三轮', { kind: 'user' }),
      msg('a3', 'assistant', '答3', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Pro' }),
      msg('u4', 'user', '第四轮', { kind: 'user' }),
    ],
    system: sys30k,
    binding: { ...binding, contextReceipt: mergeContextReceipts(s3.contextReceipt, {}, { assistantMessageId: 'a3' }) },
    sessionAlias: 'proj',
  });
  assert.equal(s4.promptText, '第四轮');
});

test('compaction checkpoint summaries (>4000 and >8000) are preserved with summary receipts and priority over old turns', () => {
  const binding = { chatUrl: 'https://gemini.google.com/app/checkpoint-preserve' };

  // 1. 5,500-char checkpoint fits completely inside MAX_SYNC_CHECKPOINT_CHARS (8000) and stays role="context"
  const cp5500 = `CP_HEAD_${'S'.repeat(5480)}_CP_END`;
  const r1 = buildGeminiOutboundPrompt({
    messages: [
      msg('cp-5500', 'user', cp5500, { kind: 'compact-checkpoint' }),
      msg('u-1', 'user', '继续', { kind: 'user' }),
    ],
    binding,
    sessionAlias: 'proj',
  });
  assert.match(r1.promptText, /<context kind="compact-checkpoint">CP_HEAD_/);
  assert.match(r1.promptText, /_CP_END<\/context>/);
  assert.doesNotMatch(r1.promptText, /<user>CP_HEAD_/);
  assert.ok(r1.contextReceipt.summaryMessageIds.includes('cp-5500'));
  assert.ok(r1.contextReceipt.mergedSummaryMessageIds.includes('cp-5500'));
  assert.ok(r1.contextReceipt.mergedDeliveredMessageIds.includes('cp-5500'));

  // 2. 12,000-char checkpoint is clipped (NOT dropped!), recorded as clippedSummary, NOT full
  const cp12k = `CP12_HEAD_${'K'.repeat(11980)}_CP12_TAIL`;
  const r2 = buildGeminiOutboundPrompt({
    messages: [
      msg('cp-12k', 'user', cp12k, { kind: 'compact-checkpoint' }),
      msg('u-2', 'user', '接着问', { kind: 'user' }),
    ],
    binding,
    sessionAlias: 'proj',
  });
  assert.match(r2.promptText, /<context kind="compact-checkpoint" clipped="true">CP12_HEAD_/);
  assert.match(r2.promptText, /_CP12_TAIL<\/context>/);
  assert.ok(r2.contextReceipt.clippedSummaryMessageIds.includes('cp-12k'));
  assert.ok(!r2.contextReceipt.mergedSummaryMessageIds.includes('cp-12k'));
  assert.ok(!r2.contextReceipt.mergedDeliveredMessageIds.includes('cp-12k'));
  assert.ok(r2.contextReceipt.mergedClippedMessageIds.includes('cp-12k'));

  // 3. Under MAX_SYNC_CHARS pressure, the most recent compaction checkpoint survives ahead of older Q&A groups
  const msgs = [
    msg('cp-old', 'user', `OLD_SUMMARY_${'O'.repeat(2000)}`, { kind: 'compact-checkpoint' }),
    msg('cp-latest', 'user', `LATEST_SUMMARY_${'N'.repeat(5000)}`, { kind: 'compact-checkpoint' }),
  ];
  for (let i = 1; i <= 15; i += 1) {
    msgs.push(msg(`u-${i}`, 'user', `问题 ${i}`, { kind: 'user' }));
    msgs.push(msg(`a-${i}`, 'assistant', `回复 ${i} ${'R'.repeat(3500)}`, { kind: 'model', provider: 'deepseek', model: 'chat' }));
  }
  msgs.push(msg('u-final', 'user', '收尾问题', { kind: 'user' }));

  const r3 = buildGeminiOutboundPrompt({ messages: msgs, binding, sessionAlias: 'proj' });
  assert.ok(MAX_SYNC_CHECKPOINT_CHARS === 8000);
  assert.match(r3.promptText, /LATEST_SUMMARY_/);
  assert.equal(r3.contextReceipt.syncHistoryGap, true);
  assert.ok(r3.contextReceipt.omittedSyncMessageIds.length > 0);
  assert.ok(r3.contextReceipt.syncStatus === 'gap' || r3.contextReceipt.syncStatus === 'gap+clipped');
  assert.ok(r3.promptText.length <= MAX_PROMPT_CHARS);

  // Empty mergeContextReceipts preserves unresolved historical gap IDs!
  const merged = mergeContextReceipts(r3.contextReceipt, {}, { assistantMessageId: 'a-final' });
  assert.deepEqual(merged.omittedSyncMessageIds, r3.contextReceipt.omittedSyncMessageIds);
  assert.equal(merged.syncHistoryGap, true);
  assert.ok(r3.promptText.match(/<dsh-history>[\s\S]*?<\/dsh-history>/)[0].length <= MAX_SYNC_CHARS + 128);
});

test('single-layer attachment escaping works across user turns, steering, and mid-turn injections', () => {
  const fileBlock = {
    type: 'file',
    attachment: {
      attachmentId: 'att-1',
      name: 'report&2026<"v1">.txt',
      mediaType: 'text/plain',
      bytes: 120,
    },
  };
  const resolvePath = () => 'D:\\dir&1\\report&2026<"v1">.txt';

  // Single user message with text containing literal XML + real file attachment
  const out = buildGeminiOutboundPrompt({
    messages: [
      msg('u-att', 'user', [
        { type: 'text', text: '请看这个文件 <fake-tag> & note' },
        fileBlock,
      ], { kind: 'user' }),
    ],
    binding: { chatUrl: 'https://gemini.google.com/app/att-escape' },
    sessionAlias: 'proj',
    resolveAttachmentPath: resolvePath,
  });
  // Literal text XML is escaped
  assert.match(out.promptText, /&lt;fake-tag&gt; &amp; note/);
  // Generated attachment tag is single-layer XML (NOT &lt;dsh-file and NOT &amp;amp;, no hint=)
  assert.match(out.promptText, /<dsh-file\b(?=[^>]*\bname="report&amp;2026&lt;&quot;v1&quot;&gt;\.txt")(?=[^>]*\bpath="D:\\dir&amp;1\\report&amp;2026&lt;&quot;v1&quot;&gt;\.txt")(?=[^>]*\bsession="proj")[^>]*\/>/);
  assert.doesNotMatch(out.promptText, /&lt;dsh-file|&amp;amp;|&amp;lt;|&amp;quot;|\bhint=/);
  assert.equal(stripDshPromptWrappers(out.promptText), '请看这个文件 &lt;fake-tag&gt; &amp; note');

  // Mid-turn injection with file attachment also single-layer escaped
  const inj = extractMidTurnInjections([
    msg('u-inj-file', 'user', [
      { type: 'text', text: '补充附件' },
      fileBlock,
    ], { kind: 'user' }),
  ], 0, null, null, resolvePath);
  const injPrompt = formatQueuedInjectionsPrompt(inj.active, { sessionAlias: 'proj' });
  assert.match(injPrompt, /<dsh-file\b(?=[^>]*\bname="report&amp;2026&lt;&quot;v1&quot;&gt;\.txt")(?=[^>]*\bpath="D:\\dir&amp;1\\report&amp;2026&lt;&quot;v1&quot;&gt;\.txt")(?=[^>]*\bsession="proj")[^>]*\/>/);
  assert.doesNotMatch(injPrompt, /&lt;dsh-file|&amp;amp;|\bhint=/);
});

test('websync_a_ recovered reply with local user or dsh ledger entry is NOT misclassified as a web import', () => {
  // 1. Local user + recovered websync_a_ assistant
  const groupsLocalUser = groupMessagesIntoLogicalTurns([
    { id: 'u-local-1', role: 'user', text: '本地提问', plainText: '本地提问', rawIndex: 0, isHumanUser: true, isPassive: false, contentHash: 'h1' },
    { id: 'websync_a_rec1', role: 'assistant', text: '找回的回答', plainText: '找回的回答', rawIndex: 1, provider: '', isHumanUser: false, isPassive: false, contentHash: 'h2' },
  ]);
  assert.equal(groupsLocalUser.length, 1);
  assert.equal(groupsLocalUser[0].isWebSync, false);

  // 2. Post-compaction orphan websync_a_ with origin:'dsh' ledger link
  const binding = {
    chatUrl: 'https://gemini.google.com/app/recovered-id',
    syncLedger: {
      version: 2,
      entries: [
        { origin: 'dsh', userMessageId: 'u-local-2', assistantMessageIds: ['websync_a_rec2'], userHash: 'hu', assistantHash: 'ha', webTurnIdx: 0 },
      ],
      watermark: { webTurnCount: 1, dshTurnCount: 1 },
    },
  };
  const { allGroups } = selectUnsyncedGroups([
    { id: 'websync_a_rec2', role: 'assistant', text: '找回的孤立回答', plainText: '找回的孤立回答', rawIndex: 0, provider: '', isHumanUser: false, isPassive: false, contentHash: 'ha' },
  ], binding);
  assert.equal(allGroups[0].isWebSync, false);

  // 3. Genuine websync_u_ + websync_a_ web import (and orphan without dsh ledger entry) stay isWebSync=true
  const genuine = groupMessagesIntoLogicalTurns([
    { id: 'websync_u_1', role: 'user', text: '网页提问', plainText: '网页提问', rawIndex: 0, isHumanUser: true, isPassive: false, contentHash: 'hw1' },
    { id: 'websync_a_1', role: 'assistant', text: '网页回答', plainText: '网页回答', rawIndex: 1, provider: GEMINI_CDP_PROVIDER_ID, isHumanUser: false, isPassive: false, contentHash: 'hw2' },
  ]);
  assert.equal(genuine[0].isWebSync, true);
  const orphanWeb = groupMessagesIntoLogicalTurns([
    { id: 'websync_a_orphan', role: 'assistant', text: '网页孤立回答', plainText: '网页孤立回答', rawIndex: 0, provider: '', isHumanUser: false, isPassive: false, contentHash: 'hw3' },
  ]);
  assert.equal(orphanWeb[0].isWebSync, true);
});

test('prompt-match handles zero-width chars, @-prefixed mention, and legacy attachment expected count edge cases', () => {
  assert.equal(matchesSubmittedPrompt('\u200bLocalMCP\u200b Hello', promptDigest('Hello'), 'LocalMCP', false), true);
  assert.equal(matchesSubmittedPrompt('LocalMCP Hello', promptDigest('Hello'), '@LocalMCP', false), true);
  assert.equal(matchesSubmittedPrompt('Compare', promptDigest('Compare'), '', true, { expected: 2 }), false);
  assert.equal(matchesSubmittedPrompt('Compare [图片] [附件: 2.png]', promptDigest('Compare [图片]'), '', true, { expected: 1 }), true);
  assert.equal(matchesSubmittedPrompt('Compare [图片] [附件: 2.png]', promptDigest('Compare'), '', true, { expected: 1 }), false);
  assert.equal(matchesSubmittedPrompt('Compare [图片]', promptDigest('Compare'), '', true, { plain: 'Compare [图片]', count: 0 }), false);
});

test('oversized (>24k) incremental section delta streams middle segment, survives shed, and resets cleanly if sections mutate mid-continuation', () => {
  const staticCore = `STATIC_CORE_6K_${'C'.repeat(6000)}_CORE_END`;
  const makeStructured = (coreText, docText) => msg('s-1', 'system', [
    { type: 'text', text: coreText },
    { type: 'text', text: docText },
  ], {
    kind: 'system-prompt',
    reset: true,
    sections: [
      { name: 'static-core', order: 0, state: 'active', contentIndex: 0 },
      { name: 'dynamic-doc', order: 10, state: 'active', contentIndex: 1 },
    ],
  });
  const chatUrl = ['https:', '', 'gemini.google.com', 'app', 'sys-delta-30k'].join('/');

  // Turn 1: establish full structured baseline
  const t1 = buildGeminiOutboundPrompt({
    messages: [makeStructured(staticCore, 'DOC_V1_SHORT'), msg('u-1', 'user', '第一轮', { kind: 'user' })],
    binding: null,
    sessionAlias: 'proj',
  });
  assert.equal(t1.contextReceipt.systemFullConfirmed, true);
  assert.ok(t1.contextReceipt.systemSectionHashes['static-core']);
  const baseReceipt = mergeContextReceipts(t1.contextReceipt, {}, { assistantMessageId: 'a-1' });

  // Turn 2: dynamic-doc grows to 30k (static-core unchanged) -> clipped incremental delta, baseline NOT prematurely advanced
  const doc30k = `${'DOC_HEAD_'.padEnd(16000, 'D')}${'DOC_MID_MARKER_'.padEnd(4000, 'M')}${'_DOC_TAIL'.padStart(10000, 'T')}`;
  const t2 = buildGeminiOutboundPrompt({
    messages: [
      makeStructured(staticCore, doc30k),
      msg('u-1', 'user', '第一轮', { kind: 'user' }),
      msg('a-1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-2', 'user', '第二轮', { kind: 'user' }),
    ],
    binding: { chatUrl, contextReceipt: baseReceipt, lastSystemHash: t1.systemHash },
    sessionAlias: 'proj',
  });
  assert.match(t2.promptText, /<dsh-system\b(?=[^>]*\bmode="patch")(?=[^>]*\bref="[^"]+")(?=[^>]*\bpart="[^"]+")[^>]*>/);
  assert.match(t2.promptText, /<gap\s*\/>/);
  const t2Ref = t2.promptText.match(/<dsh-system\b[^>]*\bref="([^"]+)"/)?.[1];
  assert.ok(t2Ref);
  assert.match(t2.promptText, /DOC_HEAD_/);
  assert.match(t2.promptText, /_DOC_TAIL/);
  assert.doesNotMatch(t2.promptText, /DOC_MID_MARKER_/);
  assert.doesNotMatch(t2.promptText, /STATIC_CORE_6K_/);
  assert.equal(t2.contextReceipt.systemFullConfirmed, false);
  assert.equal(t2.systemHash, t1.systemHash);
  assert.deepEqual(t2.contextReceipt.systemSectionHashes, t1.contextReceipt.systemSectionHashes);
  assert.ok(t2.contextReceipt.systemPartial);

  // Turn 3: huge user sheds continuation -> preserves partial cursor and Turn 1 section hashes
  const afterT2 = mergeContextReceipts(t2.contextReceipt, {}, { assistantMessageId: 'a-2' });
  const t3Shed = buildGeminiOutboundPrompt({
    messages: [
      makeStructured(staticCore, doc30k),
      msg('u-1', 'user', '第一轮', { kind: 'user' }),
      msg('a-1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-2', 'user', '第二轮', { kind: 'user' }),
      msg('a-2', 'assistant', '答2', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-3-huge', 'user', 'U'.repeat(MAX_PROMPT_CHARS - 20), { kind: 'user' }),
    ],
    binding: { chatUrl, contextReceipt: afterT2, lastSystemHash: t2.systemHash },
    sessionAlias: 'proj',
  });
  assert.equal(t3Shed.contextReceipt.systemShed, true);
  assert.deepEqual(t3Shed.contextReceipt.systemPartial, afterT2.systemPartial);
  assert.deepEqual(t3Shed.contextReceipt.systemSectionHashes, t1.contextReceipt.systemSectionHashes);

  // Turn 4: normal user completes the missing middle segment and promotes section hashes
  const afterT3 = mergeContextReceipts(t3Shed.contextReceipt, {}, { assistantMessageId: 'a-3' });
  const t4 = buildGeminiOutboundPrompt({
    messages: [
      makeStructured(staticCore, doc30k),
      msg('u-1', 'user', '第一轮', { kind: 'user' }),
      msg('a-1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-2', 'user', '第二轮', { kind: 'user' }),
      msg('a-2', 'assistant', '答2', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-4', 'user', '第四轮', { kind: 'user' }),
    ],
    binding: { chatUrl, contextReceipt: afterT3, lastSystemHash: t3Shed.systemHash },
    sessionAlias: 'proj',
  });
  assert.match(t4.promptText, /<dsh-system\b(?=[^>]*\bmode="continue")(?=[^>]*\bref="[^"]+")(?=[^>]*\bpart="[^"]+")[^>]*>/);
  assert.equal(t4.promptText.match(/<dsh-system\b[^>]*\bref="([^"]+)"/)?.[1], t2Ref);
  assert.match(t4.promptText, /DOC_MID_MARKER_/);
  assert.doesNotMatch(t4.promptText, /STATIC_CORE_6K_/);
  assert.equal(t4.contextReceipt.systemFullConfirmed, true);
  assert.equal(t4.contextReceipt.systemPartial, undefined);
  assert.notEqual(t4.contextReceipt.systemSectionHashes['dynamic-doc'], t1.contextReceipt.systemSectionHashes['dynamic-doc']);

  // Turn 5: complete -> zero resend
  const t5 = buildGeminiOutboundPrompt({
    messages: [
      makeStructured(staticCore, doc30k),
      msg('u-1', 'user', '第一轮', { kind: 'user' }),
      msg('a-1', 'assistant', '答1', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-2', 'user', '第二轮', { kind: 'user' }),
      msg('a-2', 'assistant', '答2', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-4', 'user', '第四轮', { kind: 'user' }),
      msg('a-4', 'assistant', '答4', { kind: 'model', provider: GEMINI_CDP_PROVIDER_ID, model: 'web:Neon' }),
      msg('u-5', 'user', '第五轮', { kind: 'user' }),
    ],
    binding: { chatUrl, contextReceipt: mergeContextReceipts(t4.contextReceipt, {}, { assistantMessageId: 'a-4' }), lastSystemHash: t4.systemHash },
    sessionAlias: 'proj',
  });
  assert.equal(t5.promptText, '第五轮');

  // Mid-continuation mutation: if static-core ALSO changes while dynamic-doc delta is still partial,
  // the stale cursor is discarded and both changed sections are delivered without dropping either.
  const mutated = buildGeminiOutboundPrompt({
    messages: [
      makeStructured('STATIC_CORE_CHANGED_MID_FLIGHT', 'DOC_V3_SHORT'),
      msg('u-mut', 'user', '中途改写', { kind: 'user' }),
    ],
    binding: { chatUrl, contextReceipt: afterT2, lastSystemHash: t2.systemHash },
    sessionAlias: 'proj',
  });
  assert.match(mutated.promptText, /<dsh-system mode="full">/);
  assert.match(mutated.promptText, /STATIC_CORE_CHANGED_MID_FLIGHT/);
  assert.match(mutated.promptText, /DOC_V3_SHORT/);
  assert.equal(mutated.contextReceipt.systemFullConfirmed, true);
  assert.equal(mutated.contextReceipt.systemPartial, undefined);
});
