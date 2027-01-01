import { computeStreamingTextDelta } from './router.js';

// Recognize an already closed introductory paragraph even if its inline
// formatting appeared on a later render. Do not normalize the answer itself.
function plainIntro(text) {
  return text.replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/`([^`\n]+)`/g, '$1').trimEnd();
}

// A Gemini snapshot spans tool calls. A DSH block only spans one step and
// becomes immutable at block-end. Never append a replacement to a live block.
function stepPart(snapshot, closed) {
  if (!closed) return snapshot;
  if (snapshot.startsWith(closed)) return snapshot.slice(closed.length);
  // Some rerenders change inter-panel whitespace at the tool boundary.
  const head = closed.trimEnd();
  if (head && snapshot.startsWith(head)) return snapshot.slice(head.length);
  const boundary = snapshot.indexOf('\n\n');
  if (boundary > 0 && !head.includes('\n') && plainIntro(snapshot.slice(0, boundary)) === plainIntro(head)) {
    return snapshot.slice(boundary);
  }
  // A shorter stable answer can itself be a prefix of the pre-tool text.
  return snapshot;
}

// The DOM serializer closes even a growing <pre> with a Markdown fence.
// Keep that synthetic suffix out of the append-only preview until it settles.
export function previewText(text) {
  return text.endsWith('\n```') ? text.slice(0, -4) : text;
}

export function createReplyText(closed = '') {
  let preview = '';
  let current = '';
  function append(candidate) {
    if (!candidate.startsWith(preview)) return '';
    const delta = candidate.slice(preview.length);
    preview = candidate;
    return delta;
  }
  return {
    observe(snapshot) {
      current = stepPart(snapshot, closed);
      return append(previewText(current));
    },
    // DSH's BlockAssembler uses the complete block even if a previous
    // preview can no longer be corrected with an append-only delta.
    finish() {
      return { delta: append(current), text: current };
    },
    get text() { return current; },
  };
}

// One DSH step may span several physical sends. Block indices keep growing
// across a follow-up, while the text cursor starts over for the new answer.
export function createReplyBlocks(turn) {
  let next = 0;
  let reasoningIndex = null;
  let thoughts = '';
  let textIndex = null;
  let reply = createReplyText(turn.lastText);

  function* closeReasoning() {
    if (reasoningIndex === null) return;
    const index = reasoningIndex;
    reasoningIndex = null;
    yield { type: 'block-end', index, block: { type: 'reasoning', text: thoughts } };
    thoughts = '';
  }

  function* close() {
    yield* closeReasoning();
    if (textIndex === null) return;
    const { delta, text } = reply.finish();
    const index = textIndex;
    textIndex = null;
    if (delta) yield { type: 'text-delta', index, text: delta };
    yield { type: 'block-end', index, block: { type: 'text', text } };
  }

  function* reason(snapshot) {
    const delta = computeStreamingTextDelta(turn.emittedThoughts, snapshot);
    if (delta) {
      if (reasoningIndex === null) {
        reasoningIndex = next++;
        yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' };
      }
      turn.emittedThoughts += delta;
      thoughts += delta;
      yield { type: 'reasoning-delta', index: reasoningIndex, text: delta };
    }
    turn.lastThoughts = snapshot;
  }

  function* answer(snapshot) {
    turn.awaitingPostToolText = false;
    turn.lastText = snapshot;
    const delta = reply.observe(snapshot);
    if (!delta) return;
    yield* closeReasoning();
    if (textIndex === null) {
      textIndex = next++;
      yield { type: 'block-start', index: textIndex, blockType: 'text' };
    }
    yield { type: 'text-delta', index: textIndex, text: delta };
  }

  function* tools() {
    yield* close();
    const batch = turn.pendingToolCalls.splice(0);
    turn.hadToolCalls = turn.awaitingPostToolText = true;
    for (const { callId: id, name, argumentsJson } of batch) {
      turn.emittedToolCallIds.add(id);
      if (turn.bridgeCalls?.get(id)?.finishedAt) turn.bridgeCalls.delete(id);
      const index = next++;
      yield { type: 'block-start', index, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index, id, name, argumentsDelta: argumentsJson };
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: argumentsJson } };
    }
    turn.continuationId = batch[0].callId;
  }
  return { reason, answer, tools, close, reset() { reply = createReplyText(); },
    get textOpen() { return textIndex !== null; }, get text() { return reply.text; } };
}
