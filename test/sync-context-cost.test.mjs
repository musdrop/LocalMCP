import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildGeminiOutboundPrompt as build, extractEffectiveSystemPrompt, formatQueuedInjectionsResult,
  mergeContextReceipts, MAX_PROMPT_CHARS, MAX_PARTIAL_CHUNKS, stripDshPromptWrappers,
} from '../dsh-plugin/sync/envelope.js';
import { createDeliveryJournal, reviewDelivery, planWebPull, settleReviewedDelivery } from '../dsh-plugin/sync/delivery.js';

const chatUrl = 'https://gemini.google.com/app/cost';
const user = (id, content = id) => ({ id, role: 'user', content, source: { kind: 'user' } });
const sections = (parts, reset = true) => ({
  role: 'system', content: Object.values(parts).map(text => ({ type: 'text', text })),
  source: { kind: 'system-prompt', reset, sections: Object.keys(parts).map((name, order) => ({
    name, order, contentIndex: order, state: parts[name] === null ? 'retired' : 'active',
  })) },
});
const send = (id, parts, prior, question = id) => build({
  messages: [sections(parts), user(id, question)],
  binding: prior ? { chatUrl, contextReceipt: prior.contextReceipt, lastSystemHash: prior.systemHash } : null,
});
const core = 'Stable instructions. '.repeat(150);

test('collapse identical system inputs, retain distinct bases and normalize section updates', () => {
  const base = { role: 'system', content: core };
  const same = build({ system: core, messages: [base, user('u')] });
  assert.equal(same.promptText.split('Stable instructions.').length - 1, 150);
  const folded = extractEffectiveSystemPrompt({ system: 'Caller', messages: [base,
    sections({ mode: 'old' }, false), sections({ ' mode ': 'new' }, false)] });
  assert.equal(folded.text, `Caller\n\n${core.trim()}\n\nnew`);
  const bad = sections({ mode: 'broken' }, false);
  bad.source.sections[0].contentIndex = 123;
  assert.equal(extractEffectiveSystemPrompt({ messages: [sections({ mode: 'valid' }), bad] }).text, 'valid');
  assert.equal(extractEffectiveSystemPrompt({ messages: [sections({ mode: 'valid' }), sections({ ' mode ': null }, false)] }).text, '');
});

test('compact changed sections, preserve ordering on combined reorders and restore an identical fork', () => {
  const initial = { core, mode: 'old', rules: 'final rules' };
  const first = send('one', initial);
  assert.match(first.promptText, /<section name="mode">old<\/section>/);
  const changed = send('two', { ...initial, mode: 'new' }, first);
  assert.match(changed.promptText, /<dsh-system mode="patch">\n<set name="mode">new<\/set>/);
  assert.ok(changed.promptText.length < 110);
  assert.equal(stripDshPromptWrappers(changed.promptText), 'two');
  const reordered = send('three', { rules: 'final rules', core, mode: 'latest' }, changed);
  assert.match(reordered.promptText, /final rules[\s\S]+Stable instructions[\s\S]+latest/);
  const fork = build({ binding: { chatUrl, contextReceipt: first.contextReceipt, lastSystemHash: first.systemHash, resendAfterFork: true },
    messages: [sections(initial), user('four')] });
  assert.match(fork.promptText, /Stable instructions/);
  const retired = send('drop', {}, first);
  const omitted = build({ messages: [user('skip')], binding: { chatUrl, contextReceipt: retired.contextReceipt, lastSystemHash: first.systemHash } });
  assert.equal(omitted.promptText, 'skip');
  assert.match(send('back', initial, omitted).promptText, /Stable instructions/);
});

test('a fork cannot inherit the old system receipt when the first new question fills the budget', () => {
  const parts = { core, mode: 'old' };
  const first = send('one', parts);
  const binding = { chatUrl, contextReceipt: first.contextReceipt, lastSystemHash: first.systemHash, resendAfterFork: true };
  const deferred = build({ binding, messages: [sections(parts), user('two', 'X'.repeat(MAX_PROMPT_CHARS - 40))] });
  assert.equal(deferred.contextReceipt.systemShed, true);
  assert.equal(deferred.contextReceipt.systemHash, '');
  assert.equal(deferred.contextReceipt.systemSectionHashes, undefined);
  const next = build({ binding: { ...binding, resendAfterFork: false, contextReceipt: deferred.contextReceipt },
    messages: [sections(parts), user('three')] });
  assert.match(next.promptText, /<dsh-system mode="full">/);
  assert.equal(send('four', parts, next).promptText, 'four');
});

test('an unchanged caller prefix survives a single replacement and explicit retirement', () => {
  for (const system of ['X', core]) {
    const sendWithPrefix = (id, parts, prior) => build({ system, messages: [sections(parts), user(id)],
      binding: prior && { chatUrl, contextReceipt: prior.contextReceipt } });
    const first = sendWithPrefix('a', { mode: 'alpha' });
    const next = sendWithPrefix('b', { mode: 'beta' }, first);
    assert.match(next.promptText, /beta/);
    assert.doesNotMatch(next.promptText, /Stable instructions/);
    const retired = sendWithPrefix('c', {}, next);
    assert.match(retired.promptText, /<remove name="mode"\/>/);
    assert.equal(sendWithPrefix('d', {}, retired).promptText, 'd');
  }
});

test('an abandoned or exhausted partial prompt cannot suppress a later rollback or leak its cursor', () => {
  const baseline = { core, doc: 'small' };
  const big = { core, doc: 'long '.repeat(26000) };
  const a = send('a', baseline);
  let b = send('b', big, a);
  assert.ok(b.contextReceipt.systemPartial);
  const back = send('rollback', baseline, b);
  assert.match(back.promptText, /small/);
  assert.equal(back.contextReceipt.systemPartial, undefined);
  assert.doesNotMatch(send('again', big, back).promptText, /mode="continue"/);
  for (let i = 1; i < MAX_PARTIAL_CHUNKS; i++) b = send(`b${i}`, big, b);
  assert.ok(b.contextReceipt.systemClippedHash);
  assert.equal(send('same', big, b).promptText, 'same');
  const reverted = send('revert', baseline, b);
  assert.equal(reverted.contextReceipt.systemClippedHash, '');
  assert.match(send('repeat', big, reverted).promptText, /long long/);
});

test('a near-full question does not burn continuation attempts or rewind progress', () => {
  const parts = { core, doc: '文'.repeat(60000) };
  const first = send('a', parts, send('base', { core, doc: 'old' }));
  let next = build({ messages: [user('omitted')], binding: { chatUrl, contextReceipt: first.contextReceipt } });
  assert.equal(next.promptText, 'omitted');
  assert.deepEqual(next.contextReceipt.systemPartial, first.contextReceipt.systemPartial);
  for (let i = 0; i < MAX_PARTIAL_CHUNKS; i++) {
    const question = '问'.repeat(MAX_PROMPT_CHARS - 500);
    next = send('busy' + i, parts, next, question);
    assert.equal(next.promptText, question);
    assert.deepEqual(next.contextReceipt.systemPartial, first.contextReceipt.systemPartial);
  }
  const middle = send('b', parts, next);
  assert.ok(middle.contextReceipt.systemSentChars > first.contextReceipt.systemSentChars);
  const end = send('c', parts, middle);
  assert.ok(end.contextReceipt.systemFullConfirmed);
  assert.equal([first, middle, end].reduce((n, p) => n + p.promptText.split('文').length - 1, 0), 60000);
  assert.equal(send('d', parts, end).promptText, 'd');
});

test('a new notice reopens only the missing context of a confirmed Q&A', () => {
  const q = user('u', 'PREVIOUS '.repeat(400));
  const a = { id: 'a', role: 'assistant', content: 'REPLY '.repeat(600) };
  const original = build({ messages: [q, a, user('new')] });
  const notice = { id: 'n', role: 'developer', content: 'new alert' };
  const next = build({ binding: { chatUrl, contextReceipt: original.contextReceipt }, messages: [q, notice, a, user('new'),
    { role: 'assistant', id: 'ack', content: 'ok', source: { provider: 'gemini-web-cdp' } }, user('last', 'go')] });
  assert.deepEqual(next.contextReceipt.syncIncludedMessageIds, ['n']);
  assert.match(next.promptText, /new alert/);
  assert.doesNotMatch(next.promptText, /PREVIOUS|REPLY/);
  assert.ok(next.promptText.length < 140);
  assert.deepEqual(next.contextReceipt.deliveredPairs, []);
});

test('queue and transcript share one notice, clock snapshots collapse and repeated human input survives', () => {
  const item = { id: 'n', role: 'developer', text: 'NOTICE', sourceKind: 'agent-message' };
  const out = build({ messages: [{ id: 'n', role: 'developer', content: item.text, source: { kind: item.sourceKind } },
    user('u1', 'same'), user('u2', 'same')], queuedPassiveInjections: [item, item] });
  assert.equal(out.promptText.split('NOTICE').length - 1, 1);
  assert.equal(out.promptText.split('same').length - 1, 2);
  assert.deepEqual(out.contextReceipt.targetMessageIds, ['u1', 'u2']);
  const clock = { role: 'developer', sourceKind: 'time-context', sourceForm: 'snapshot', isPassive: true };
  const batch = formatQueuedInjectionsResult([{ ...clock, id: 'old', text: 'yesterday' }, item,
    { ...clock, id: 'now', text: 'today' }, { ...item, id: 'distinct' }]);
  assert.doesNotMatch(batch.text, /yesterday/);
  assert.equal(batch.text.split('NOTICE').length - 1, 2);
  assert.deepEqual(batch.fullIds, ['n', 'now', 'distinct']);
});

test('compacting clocks does not shift a legacy raw-message cutoff past the next notice', () => {
  const clock = id => ({ role: 'developer', id, content: id, source: { kind: 'time-context', form: 'snapshot' } });
  const out = build({ binding: { chatUrl, lastSyncedCount: 2 }, messages: [clock('old'), clock('new'),
    { role: 'developer', id: 'notice', content: 'ALERT' }, user('q')] });
  assert.deepEqual(out.contextReceipt.syncIncludedMessageIds, ['notice']);
  assert.match(out.promptText, /ALERT/);
});

test('a verified delayed prompt advances the matching receipt once and cannot roll back a newer one', () => {
  const first = send('one', { core, mode: 'old' });
  const second = send('two', { core, mode: 'new' }, first);
  const third = send('three', { core, mode: 'newest' }, second);
  let binding = { chatUrl, contextReceipt: first.contextReceipt };
  const store = { get: () => binding, set: (_, patch) => (binding = { ...binding, ...patch }) };
  const journal = createDeliveryJournal({ store, status() {} });
  journal.prepare({ sessionId: 'sid', binding, tab: { id: 'tab' }, baselineUserCount: 1, contextReceipt: second.contextReceipt }, second.promptText, {});
  const deferred = JSON.parse(JSON.stringify(reviewDelivery(binding)));
  const candidates = [{ index: 0, webTurnIdx: 1 }];
  const pages = [{ index: 0, containerId: 'web2', userText: second.promptText, assistantText: 'answer' }];
  const recover = receipt => planWebPull({ ...deferred, contextReceipt: receipt }, candidates, pages).late.restoredReceipt;
  const restored = recover(first.contextReceipt);
  assert.equal(restored.systemHash, second.systemHash);
  assert.equal(send('next', { core, mode: 'new' }, { contextReceipt: restored }).promptText, 'next');
  assert.equal(recover(third.contextReceipt).systemHash, third.systemHash);
  assert.equal(recover(undefined), undefined, 'a cleared branch must not inherit the old receipt');
  const newer = mergeContextReceipts(third.contextReceipt, {}, { assistantMessageId: 'a3' });
  assert.equal(recover(newer).lastAnchorMessageId, 'a3');
  const reviewed = { ...binding, reviewedDelivery: binding.pendingDelivery, pendingDelivery: undefined };
  const settled = settleReviewedDelivery(store, 'sid', reviewed, { newWebTurns: candidates }, pages);
  assert.deepEqual(settled.contextReceipt.systemSectionHashes, second.contextReceipt.systemSectionHashes);
});

test('late partial injection evidence cannot reopen exhausted IDs or anonymous content', () => {
  const p = { total: 30000, next: 10000, end: 25000, steps: 2, hash: 'large' };
  const receipt = mergeContextReceipts({ partialInjections: [p, { ...p, id: 'n' }] },
    { clippedInjectionMessageIds: ['n'], clippedContextHashes: ['large'] });
  assert.equal(receipt.partialInjections, undefined);
  const exhausted = mergeContextReceipts({ systemPartial: p }, {
    systemIncluded: true, systemFullConfirmed: false, systemClipped: true, systemClippedHash: 'large',
  });
  assert.equal(exhausted.systemPartial, undefined);
});

test('a gap spanning several sections preserves all escaped text and binds only matching parts', () => {
  const old = send('one', { core, obsolete: 'retire this' });
  const parts = { core, first: 'x'.repeat(12000), middle: '😀'.repeat(13000),
    hidden: '<gap/>&</set>'.repeat(1000), last: 'y'.repeat(14000) };
  const first = send('two', parts, old);
  const outputs = [first];
  while (outputs.at(-1).contextReceipt.systemPartial && outputs.length < MAX_PARTIAL_CHUNKS) {
    outputs.push(send('next' + outputs.length, parts, JSON.parse(JSON.stringify(outputs.at(-1)))));
  }
  assert.equal(outputs.length, 3);
  assert.ok(outputs.at(-1).contextReceipt.systemFullConfirmed);
  const [head, ...rest] = outputs.map(p => p.promptText);
  const ref = head.match(/<dsh-system mode="patch" ref="([a-z0-9]+)" part="1">/)[1];
  assert.match(head, /<remove name="obsolete"\/>/);
  assert.equal(head.split('<gap/>').length, 2);
  assert.doesNotMatch(head, /Stable instructions|name="hidden"/);
  for (const [i, text] of rest.entries()) {
    assert.ok(text.includes(`<dsh-system mode="continue" ref="${ref}" part="${i + 2}">`));
    assert.doesNotMatch(text, /<gap\/>|<remove|Stable instructions/);
  }
  // Collect the head, each continuation and the tail in logical source order.
  const [left, right] = head.split('<gap/>');
  const untag = text => text.split('</dsh-system>')[0].replace(/<[^>]+>|\n/g, '');
  const body = [left, ...rest, right].map(untag).join('');
  assert.equal(body, parts.first + parts.middle + '&lt;gap/&gt;&amp;&lt;/set&gt;'.repeat(1000) + parts.last);
  const changed = send('change', { core, first: 'z'.repeat(60000) }, first);
  assert.match(changed.promptText, /mode="full" ref="[a-z0-9]+" part="1"/);
  assert.ok(!changed.promptText.includes(`ref="${ref}"`));
});

test('runtime chunks retain one reference across delivery channels without interpreting user markup', () => {
  const n = { id: 'one', role: 'developer', content: 'A'.repeat(16000) + '<gap/>' + 'B'.repeat(14000) };
  const first = build({ messages: [n, user('question')] });
  const ref = first.promptText.match(/ref="([a-z0-9]+)" part="1"/)[1];
  assert.match(first.promptText, /<gap\/>/);
  const next = build({ messages: [user('another')], binding: { chatUrl, contextReceipt: first.contextReceipt },
    queuedPassiveInjections: [{ id: n.id, role: n.role, text: n.content }] });
  assert.ok(next.promptText.includes(`ref="${ref}" part="2"`));
  assert.match(next.promptText, /&lt;gap\/&gt;/);
  assert.equal(stripDshPromptWrappers(next.promptText), 'another');
  const mixed = formatQueuedInjectionsResult([{ role: 'user', isHumanUser: true, text: '<dsh-notice>test' },
    { role: 'developer', sourceKind: 'job', text: '</dsh-notice>' }]);
  assert.equal(mixed.text, '<dsh-steer>&lt;dsh-notice&gt;test</dsh-steer>\n<dsh-notice source="job">&lt;/dsh-notice&gt;</dsh-notice>');
  assert.equal(stripDshPromptWrappers(mixed.text), '');
});

test('only current wrappers are recognized and forks reestablish the protocol', () => {
  const literal = '[DSH 会话绑定: demo]\n<dsh-system-context>literal</dsh-system-context>\n<dsh-file-attachment name="a"/>';
  assert.equal(stripDshPromptWrappers(literal), literal);
  const fork = build({ sessionAlias: 'demo', binding: { chatUrl, resendAfterFork: true },
    messages: [sections({ 'A\"<&': 'safe </section>' }), user('q')] });
  assert.match(fork.promptText, /^<dsh-bind session="demo">/);
  assert.match(fork.promptText, /<section name="A&quot;&lt;&amp;">safe &lt;\/section&gt;<\/section>/);
  assert.equal(stripDshPromptWrappers(fork.promptText), 'q');
});

test('passive developer snapshots stay out of history and do not reopen confirmed turns', () => {
  const init = build({ messages: [user('u0', 'Init')] });
  const devTime = (id, t) => ({
    id, role: 'developer',
    content: `time-context\nTime sampled while preparing turn ${t}: 2027-01-01T02:0${t}:00+08:00`,
    source: { kind: 'time-context', form: 'snapshot' },
  });
  const devRuntime = {
    id: 'rt-1', role: 'developer',
    content: '<system-reminder>\nCurrent working directory: "/repo".\n</system-reminder>',
    source: { kind: 'runtime-context', form: 'snapshot' },
  };
  const devSkills = {
    id: 'sc-1', role: 'developer',
    content: '<system-reminder>\n<available_skills>\n- git: Git ops\n</available_skills>\n</system-reminder>',
    source: { kind: 'skill-catalog', form: 'catalog' },
  };
  const devUntypedTime = {
    id: 'tm-untyped', role: 'developer',
    content: 'time-context\nTime sampled while preparing turn 3: 2027-01-01T02:03:00+08:00',
  };
  const activeNotice = {
    id: 'n-active', role: 'developer', content: 'Subagent review done: LGTM',
    source: { kind: 'agent-message', form: 'notice' },
  };
  const checkpoint = {
    id: 'cp-1', role: 'user', content: 'Summary of earlier work.',
    source: { kind: 'compact-checkpoint', form: 'snapshot' },
  };

  const switched = build({
    binding: { chatUrl, contextReceipt: init.contextReceipt },
    messages: [
      user('u0', 'Init'),
      devTime('tm-0', 0),
      { id: 'a0', role: 'assistant', content: 'Ready.', source: { provider: 'gemini-web-cdp' } },
      devRuntime, devSkills, devTime('tm-1', 1),
      user('u1', 'Explain foo.js'),
      { id: 'a1', role: 'assistant', content: 'foo.js exports bar().', source: { provider: 'other-model' } },
      activeNotice, checkpoint, devUntypedTime,
      user('u2', 'Now write tests'),
    ],
  });
  assert.doesNotMatch(switched.promptText, /Current working directory|available_skills|Time sampled/);
  assert.match(switched.promptText, /Subagent review done: LGTM/);
  assert.match(switched.promptText, /Summary of earlier work\./);
  assert.match(switched.promptText, /Explain foo\.js/);

  const confirmed = build({
    binding: { chatUrl, contextReceipt: init.contextReceipt },
    messages: [
      user('u0', 'Init'),
      devTime('tm-mid', 0),
      { id: 'a0', role: 'assistant', content: 'Ready.', source: { provider: 'gemini-web-cdp' } },
      user('u1', 'Follow up'),
    ],
  });
  assert.equal(confirmed.promptText, 'Follow up');
});

test('history retains developer checkpoints, instructions and relays even when they look like snapshots', () => {
  const dev = (kind, form, content) => ({ id: kind, role: 'developer', content, source: { kind, form } });
  const result = build({ messages: [
    dev('compact-checkpoint', 'snapshot', 'Checkpoint decisions'),
    dev('agent-message', 'snapshot', 'Worker found a blocker'),
    dev('runtime-context', 'instructions', 'Keep this rule'),
    dev('agent-instructions', 'snapshot', 'Follow this rule'),
    dev('unrecognized-producer', 'snapshot', 'Future message'),
    dev('tool-jobs', 'notice', 'time-context\nTime sampled while preparing turn 2: check this'),
    user('q', 'Time sampled while preparing turn 3'),
    dev('another-relay', 'relay', 'Follow-up update'),
  ] });
  for (const phrase of ['Checkpoint decisions', 'Worker found a blocker', 'Keep this rule', 'Follow this rule',
    'Future message', 'check this', 'Time sampled while preparing turn 3', 'Follow-up update']) {
    assert.ok(result.promptText.includes(phrase), phrase);
  }
});

test('runtime deduplication handles outer whitespace, multi-variant IDs, and untyped time-context snapshots', () => {
  const init = build({ messages: [user('u0', 'Init')] });
  const trimmed = build({
    binding: { chatUrl, contextReceipt: init.contextReceipt },
    messages: [
      user('u0', 'Init'),
      { id: 'a0', role: 'assistant', content: 'Ready.', source: { provider: 'gemini-web-cdp' } },
      { id: 'n-dup', role: 'developer', content: 'Worker done.', source: { kind: 'agent-message' } },
      user('u1', 'Next?'),
    ],
    queuedPassiveInjections: [
      { id: ' n-dup ', role: 'developer', sourceKind: 'agent-message', text: 'Worker done.\n' },
    ],
  });
  assert.equal(trimmed.promptText.split('Worker done.').length - 1, 1);

  const multi = build({
    binding: { chatUrl, contextReceipt: init.contextReceipt },
    messages: [
      user('u0', 'Init'),
      { id: 'a0', role: 'assistant', content: 'Ready.', source: { provider: 'gemini-web-cdp' } },
      { id: 'n-v', role: 'developer', content: 'Status v1', source: { kind: 'agent-message' } },
      user('u1', 'Check'),
    ],
    queuedPassiveInjections: [
      { id: 'n-v', role: 'developer', sourceKind: 'agent-message', text: 'Status v1' },
      { id: 'n-v', role: 'developer', sourceKind: 'agent-message', text: 'Status v2' },
    ],
  });
  assert.equal(multi.promptText.split('Status v1').length - 1, 1);
  assert.equal(multi.promptText.split('Status v2').length - 1, 1);
  assert.doesNotMatch(multi.promptText, /<dsh-history>/);

  const diffSource = formatQueuedInjectionsResult([
    { id: 'same-id', role: 'developer', sourceKind: 'agent-message', text: 'hello' },
    { id: 'same-id', role: 'developer', sourceKind: 'tool-jobs', text: 'hello' },
    { id: 'same-id', role: 'user', sourceKind: 'agent-message', text: 'hello' },
  ]);
  assert.equal(diffSource.text.split('hello').length - 1, 3);

  const clock = formatQueuedInjectionsResult([
    { id: 'c1', role: 'developer', sourceKind: 'time-context', isPassive: true, text: 'Time 10:00' },
    { id: 'c2', role: 'developer', sourceKind: 'time-context', isPassive: true, text: 'Time 10:05' },
    { id: 'n1', role: 'developer', sourceKind: 'agent-message', text: 'Build green' },
  ]);
  assert.doesNotMatch(clock.text, /Time 10:00/);
  assert.match(clock.text, /Time 10:05/);
  assert.match(clock.text, /Build green/);
  assert.deepEqual(clock.fullIds, ['c2', 'n1']);
});
