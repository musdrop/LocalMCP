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
