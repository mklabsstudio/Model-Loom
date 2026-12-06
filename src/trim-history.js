// A model server is sent a long chat without what its earlier steps no longer need: the reasoning of those steps,
// the full text of files they wrote, long command output and pictures they looked at. Claude Code keeps all of it
// (and resends it with every request) until a compression; a 40-minute coding task on a 200k local model filled
// the window that way. The chat itself is not changed: only the request, and a marker says what was left out.
//
// Every move of the boundary costs the server its prompt cache: all that follows the system prompt is read again
// (a 220k local model: 30-90k tokens, 20-80 s each time; a boundary that moved every 8 steps took 15 of 60 minutes).
// So the boundary moves by size, not by steps: nothing is trimmed until the request reaches HIGH (half the AI's
// window where it is known), and then the older steps are trimmed down to half of that, so the next move is as far
// away as the work that fills the other half. The boundary is worked out from the messages alone, replaying the
// chat from its start, so every request of a chat gets the same one until the size calls for the next move.

const KEEP = 8;              // the latest assistant steps always sent whole
const STEP = 8;              // where the whole steps alone pass HIGH, the boundary moves this many steps at a time
const FROM_CHARS = 240000;   // HIGH when the AI's window is not known; a request below it is never trimmed
const WINDOW_SHARE = 0.5;    // HIGH as a share of the window, at CHARS_PER_TOKEN (JSON runs nearer 5: under half)
const CHARS_PER_TOKEN = 4;
const LONG_TEXT = 2000;      // a tool output longer than this keeps its start
const KEPT_START = 600;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const FILE_FIELDS = ['content', 'new_string', 'old_string', 'new_source'];

// The size (characters) at which the boundary moves, and the size it trims down to.
export function trimMarks(window) {
  const high = window > 0 ? Math.max(FROM_CHARS, Math.round(window * CHARS_PER_TOKEN * WINDOW_SHARE)) : FROM_CHARS;
  return { high, low: high / 2 };
}

const lines = (text) => text.split('\n').length;

function trimInput(name, input) {
  if (!FILE_TOOLS.has(name) || !input || typeof input !== 'object') return input;
  const out = { ...input };
  for (const field of FILE_FIELDS) {
    if (typeof out[field] === 'string' && out[field].length > LONG_TEXT) {
      out[field] = `[${lines(out[field])} lines written in an earlier step, left out to save context: your memory of this text is no longer exact, Read the file's lines before you Edit them]`;
    }
  }
  if (Array.isArray(out.edits)) out.edits = out.edits.map((edit) => trimInput('Edit', edit));
  return out;
}

function trimOutput(content) {
  if (typeof content === 'string') {
    return content.length > LONG_TEXT
      ? `${content.slice(0, KEPT_START)}\n[${content.length - KEPT_START} more characters of this earlier output left out to save context; if a history lookup tool is listed, search the original history for these lines, otherwise run it again if you need them]`
      : content;
  }
  if (!Array.isArray(content)) return content;
  return content.map((part) => {
    if (part?.type === 'image') return { type: 'text', text: '[an image looked at in an earlier step, left out to save context; open it again if you need it]' };
    if (part?.type === 'text' && typeof part.text === 'string') return { ...part, text: trimOutput(part.text) };
    return part;
  });
}

function trimMessage(message) {
  if (!Array.isArray(message?.content)) return message;
  if (message.role === 'assistant') {
    const content = message.content
      .filter((block) => block?.type !== 'thinking' && block?.type !== 'redacted_thinking')
      .map((block) => (block?.type === 'tool_use' ? { ...block, input: trimInput(block.name, block.input) } : block));
    return { ...message, content: content.length ? content : [{ type: 'text', text: '(reasoning left out)' }] };
  }
  return { ...message, content: message.content.map((block) => (block?.type === 'tool_result' ? { ...block, content: trimOutput(block.content) } : block)) };
}

// One message of a saved chat, for a chat that resumes with its older steps trimmed (Settings → General → Trim old
// steps when the cache is cold; context-compression.js trimChatFile). old: the message is older than the steps kept
// whole, and goes as trimMessage sends it. Every assistant message loses its reasoning, the kept ones too: a thinking
// block is valid only after the very messages it was written after, and the API rejects (400) a chat that replays one
// after an earlier message was changed. null: nothing is left (a saved entry that held only reasoning).
// An old step's long command (a script in a Bash heredoc, a remote command) also keeps only its start: it has run, and
// its output stays. In chat 7ca61062 these were 35% of what the trimmed chat still sent. Only for a saved chat; the
// relay's per-request trimming keeps commands whole.
const COMMAND_FIELDS = ['command', 'script', 'code'];
const LONG_COMMAND = 1000;
const KEPT_COMMAND = 300;
function trimCommand(input) {
  if (!input || typeof input !== 'object') return input;
  let out = input;
  for (const field of COMMAND_FIELDS) {
    const text = input[field];
    if (typeof text !== 'string' || text.length <= LONG_COMMAND) continue;
    out = { ...out, [field]: `${text.slice(0, KEPT_COMMAND)}\n[${text.length - KEPT_COMMAND} more characters of this command, run in an earlier step, left out to save context]` };
  }
  return out;
}

// A chat that ran on GPT keeps its tool steps as text (transcript.js rolloutMessages and claudeEntries write
// "[tool call name] input" and "[tool result] output"), not as tool_use/tool_result blocks. An old one is trimmed the
// same way: in chat e06884e2 these texts were 75% of the history and the block-only trim saved 1.9%.
const TEXT_CALL = /^\[tool call [^\]\n]*\] /;
const TEXT_RESULT = '[tool result] ';
function trimTextCall(text) {
  const head = text.match(TEXT_CALL)[0];
  const input = text.slice(head.length);
  return input.length > LONG_COMMAND
    ? `${head}${input.slice(0, KEPT_COMMAND)}\n[${input.length - KEPT_COMMAND} more characters of this command, run in an earlier step, left out to save context]`
    : text;
}
const trimTextStep = (role, block) => {
  if (block?.type !== 'text' || typeof block.text !== 'string') return block;
  if (role === 'assistant' && TEXT_CALL.test(block.text)) return { ...block, text: trimTextCall(block.text) };
  if (role === 'user' && block.text.startsWith(TEXT_RESULT)) return { ...block, text: TEXT_RESULT + trimOutput(block.text.slice(TEXT_RESULT.length)) };
  return block;
};

export function trimSavedMessage(message, { old = false } = {}) {
  if (!Array.isArray(message?.content)) return message;
  if (message.role === 'assistant') {
    const content = message.content
      .filter((block) => block?.type !== 'thinking' && block?.type !== 'redacted_thinking')
      .map((block) => (old && block?.type === 'tool_use' ? { ...block, input: trimCommand(trimInput(block.name, block.input)) } : block))
      .map((block) => (old ? trimTextStep('assistant', block) : block));
    return content.length ? { ...message, content } : null;
  }
  if (!old) return message;
  const trimmed = trimMessage(message);
  return { ...trimmed, content: trimmed.content.map((block) => trimTextStep('user', block)) };
}

// A picture costs the model about 1600 tokens whatever its file size; its base64 text (100k characters and more)
// would otherwise read as a third of a small window and move the boundary after every screenshot.
const IMAGE_CHARS = 6400;
const imageData = (part) => (part?.type === 'image' && typeof part.source?.data === 'string' ? part.source.data.length - IMAGE_CHARS : 0);
export function sizeOf(value) {
  let size = JSON.stringify(value)?.length || 0;
  for (const block of Array.isArray(value?.content) ? value.content : []) {
    size -= imageData(block);
    if (block?.type === 'tool_result' && Array.isArray(block.content)) for (const part of block.content) size -= imageData(part);
  }
  return size;
}

// How many of the first messages go trimmed. The chat is replayed: where a request (it ends with a user message)
// passed HIGH, the boundary moved forward until the request was down to LOW, never into the latest KEEP steps
// (and when those alone are larger than LOW, only STEP steps at a time).
// base: the size of the rest of the request (system prompt, tools).
function boundary(messages, full, { high, low }, base) {
  const slim = new Map();
  const saved = (i) => {
    if (!slim.has(i)) slim.set(i, full[i] - sizeOf(trimMessage(messages[i])));
    return slim.get(i);
  };
  const steps = [];
  let cut = 0;
  let size = base;
  // The size a move left. Trimmed steps keep their calls and short outputs, so a long chat can stay past LOW (and
  // even HIGH) after a move: a 75-minute Inkling task stayed at 370-460k characters and the boundary moved every 8
  // steps, a full re-read of 110-140k tokens (40-90 s) every 1.5-3 minutes. The next move waits for as much new work
  // as a move from HIGH to LOW frees; past that the relay's compaction (relay-compact.js) holds the size.
  let after = 0;
  for (let i = 0; i < messages.length; i++) {
    size += full[i];
    if (messages[i]?.role === 'assistant') steps.push(i);
    if (messages[i]?.role !== 'user' || size <= Math.max(high, after + high - low) || steps.length <= KEEP) continue;
    const whole = steps[steps.length - KEEP];
    let to = cut;
    let left = size;
    let freed = 0;
    while (to < whole && left > low) {
      if (messages[to]?.role === 'assistant') freed++;
      left -= saved(to++);
    }
    // Steps so large that the whole ones alone pass HIGH: the boundary still waits for STEP of them, not for each.
    if (left > low && freed < STEP) continue;
    cut = to;
    size = left;
    after = left;
  }
  return cut;
}

// Only the latest step's reasoning goes to the server; the earlier steps go with their calls and results. A Jeep coder's
// reasoning was 324k of the ~760k characters its 87-minute task added, all of it resent with every step, and the chat
// was compacted 3 times. Cache-friendly: what was sent before changes only in the step before the latest (it loses
// its reasoning), so the server reads again that step and the new one, not the chat. Returns the same array when
// nothing changes.
export function withoutOldThinking(messages) {
  if (!Array.isArray(messages)) return messages;
  const last = messages.findLastIndex((message) => message?.role === 'assistant');
  let changed = false;
  const out = messages.map((message, i) => {
    if (i >= last || message?.role !== 'assistant' || !Array.isArray(message.content)) return message;
    const content = message.content.filter((block) => block?.type !== 'thinking' && block?.type !== 'redacted_thinking');
    if (content.length === message.content.length) return message;
    changed = true;
    return { ...message, content: content.length ? content : [{ type: 'text', text: '(reasoning left out)' }] };
  });
  return changed ? out : messages;
}

// The messages of a request with the older steps trimmed. The user's own words (text and attached images) stay.
// size: the request's size in bytes when known (a short one is not measured again); window: the AI's context window in
// tokens; base: the size of the request without its messages.
export function trimMessages(messages, { size, window, base = 0 } = {}) {
  if (!Array.isArray(messages)) return messages;
  const marks = trimMarks(window);
  if (size < marks.high) return messages;
  const full = messages.map(sizeOf);
  if (base + full.reduce((sum, n) => sum + n, 0) <= marks.high) return messages;
  const cut = boundary(messages, full, marks, base);
  if (!cut) return messages;
  return messages.map((message, i) => (i < cut ? trimMessage(message) : message));
}

export function trimRequest(request, options = {}) {
  if (!Array.isArray(request?.messages)) return request;
  if (options.size !== undefined && options.size < FROM_CHARS) return request;
  // The same for every request of a chat, unlike the body's byte length, which counts the messages too.
  const base = sizeOf({ ...request, messages: undefined });
  const messages = trimMessages(request.messages, { window: options.window, base });
  return messages === request.messages ? request : { ...request, messages };
}
