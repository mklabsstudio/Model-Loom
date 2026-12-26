// Compresses a long chat for an AI with a smaller context window (a local model that cannot take a 1M-token chat).
// Claude Code's own /compact asks the model to summarize the whole chat in one request, which such a model cannot
// read. Here the chat is read in parts instead: thinking is dropped and images represented by markers; what the user
// and the agent wrote is read in full, tool calls and their output shortened (a file written whole can be read again,
// and with it the parts were half as many: a 15-minute compression on a local model), part by part, each request
// carrying the summary so far and the next part. The last turns stay word for word. The result goes into a fork of the chat in Claude Code's own compaction format (a
// compact_boundary line and a summary message), so a resumed chat starts from the summary while the whole history
// stays in the file and in the window.
import crypto from 'node:crypto';
import fs from 'node:fs';

// Tokens from characters: code and Cyrillic text run at 2.5–4 characters a token in local tokenizers; 3 errs low.
export const tokensOf = (chars) => Math.ceil(chars / 3);
const IMAGE_TOKENS = 1600;

// Parts of the target AI's window: the summary and the verbatim tail together leave about half of it for the work.
const SUMMARY_SHARE = 0.15;
const TAIL_SHARE = 0.25;
const SUMMARY_MAX = 16000;         // tokens: a longer summary only repeats itself
const PROMPT_TOKENS = 1200;        // the instructions of each request
const MARGIN = 0.85;               // the token estimate is rough

// What a cleaned message may keep, in characters.
const TEXT_MAX = 6000;
const TOOL_INPUT_MAX = 1200;
const TOOL_RESULT_MAX = 1500;

// Read in blocks, line by line: the whole file as one string took several times its size in memory (a 70 MB chat: 490 MB).
const READ_BLOCK = 1024 * 1024;
function eachLine(file, take) {
  const fd = fs.openSync(file, 'r');
  try {
    const block = Buffer.allocUnsafe(READ_BLOCK);
    let parts = [];                      // the line so far, when it spans blocks
    const line = (end) => {
      const whole = parts.length ? Buffer.concat([...parts, end]) : end;
      parts = [];
      return take(whole);
    };
    for (let read; (read = fs.readSync(fd, block, 0, block.length, null)) > 0;) {
      let start = 0;
      for (let at; (at = block.subarray(0, read).indexOf(10, start)) >= 0; start = at + 1) if (line(block.subarray(start, at)) === false) return;
      if (start < read) parts.push(Buffer.from(block.subarray(start, read)));
    }
    if (parts.length) line(Buffer.alloc(0));
  } finally {
    fs.closeSync(fd);
  }
}

export function readChat(file) {
  const entries = [];
  eachLine(file, (bytes) => {
    const line = bytes.toString('utf8');
    if (!line.trim()) return;
    try { entries.push(JSON.parse(line)); } catch { /* a line cut by a crash */ }
  });
  return entries;
}

// Whether any line of the chat file holds the text, without parsing it.
export function chatFileHas(file, text) {
  let found = false;
  eachLine(file, (bytes) => {
    found = bytes.includes(text);
    return !found;
  });
  return found;
}

// The messages a resumed chat would send, oldest first: from the newest message back along parentUuid to the last
// compaction. A boundary that keeps messages word for word (preservedMessages) hangs them under its summary, as
// Claude Code does when it loads the chat.
export function activeChain(entries) {
  const byUuid = new Map();
  for (const entry of entries) if (entry.uuid) byUuid.set(entry.uuid, entry);
  const parent = new Map([...byUuid.values()].map((e) => [e.uuid, e.parentUuid || null]));
  const preservedLeaves = new Map();
  for (const entry of entries) {
    const kept = entry.type === 'system' && entry.subtype === 'compact_boundary' && entry.compactMetadata?.preservedMessages;
    if (!kept?.uuids?.length || kept.uuids.some((id) => !byUuid.has(id))) continue;
    preservedLeaves.set(kept.anchorUuid, kept.uuids.at(-1));
    let previous = kept.anchorUuid;
    for (const id of kept.uuids) {
      parent.set(id, previous);
      previous = id;
    }
  }
  let leaf = [...entries].reverse().find((e) => e.uuid && !e.isSidechain && (e.type === 'user' || e.type === 'assistant'));
  if (preservedLeaves.has(leaf?.uuid)) leaf = byUuid.get(preservedLeaves.get(leaf.uuid));
  const chain = [];
  const seen = new Set();
  for (let entry = leaf; entry && !seen.has(entry.uuid); entry = byUuid.get(parent.get(entry.uuid))) {
    seen.add(entry.uuid);
    chain.unshift(entry);
    if (entry.type === 'system' && entry.subtype === 'compact_boundary') break;
  }
  return chain;
}

const blocksOf = (entry) => {
  const content = entry.message?.content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content : [];
};

// A prompt the user wrote (not a tool result, a reminder or an earlier summary): where a kept tail may start.
const isPrompt = (entry) => entry.type === 'user' && !entry.isMeta && !entry.isCompactSummary
  && blocksOf(entry).some((b) => b.type === 'text' && b.text.trim() && !b.text.startsWith('<'))
  && !blocksOf(entry).some((b) => b.type === 'tool_result');

// The tokens a message takes as it is, for the verbatim tail.
function rawTokens(entry) {
  let chars = 0;
  let images = 0;
  for (const block of blocksOf(entry)) {
    if (block.type === 'image') images++;
    else if (block.type === 'tool_result' && Array.isArray(block.content)) {
      for (const part of block.content) {
        if (part.type === 'image') images++;
        else chars += withoutBlobs(JSON.stringify(part)).length;
      }
    } else chars += withoutBlobs(JSON.stringify(block)).length;
  }
  return tokensOf(chars) + images * IMAGE_TOKENS;
}

const cut = (text, max) => {
  if (text.length <= max) return text;
  const head = Math.round(max * 0.65);
  const tail = max - head;
  const lines = text.slice(head, text.length - tail).split('\n').length;
  return `${text.slice(0, head)}\n[… ${lines} lines cut …]\n${text.slice(text.length - tail)}`;
};
// Base64 data in text (a screenshot or file a tool read as text) means nothing to a model as text, yet it takes most of
// a chat's size: a 1.5 MB screenshot is half a million estimated tokens. The model saw such data as an image or not at
// all, so it becomes a marker that keeps its size.
const BLOB = /[A-Za-z0-9+/]{2000,}={0,2}/g;
export const withoutBlobs = (text) => (text.length < 2000 ? text
  : text.replace(BLOB, (data) => (/[a-z]/.test(data) && /[A-Z]/.test(data) && /[0-9]/.test(data)
    ? `[base64 data, ${Math.max(1, Math.round(data.length * 0.75 / 1024))} KB, not shown]` : data)));
const resultText = (content) => (typeof content === 'string' ? content
  : (content || []).map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[image]' : '')).join('\n'));
// Long strings in a tool call (a file written whole, an edit's old and new text) are cut; paths and commands stay.
const toolInput = (input) => cut(JSON.stringify(input, (key, value) => (typeof value === 'string' && value.length > 400 ? cut(value, 400) : value)), TOOL_INPUT_MAX);

// One message as plain text for the summarizing model, without thinking, images and most of the tool output.
// preserve keeps text whole; fullTools (preserve by default) also the tool calls and their output.
export function cleanMessage(entry, { preserve = false, fullTools = preserve } = {}) {
  if (entry.isMeta || (entry.type !== 'user' && entry.type !== 'assistant')) return '';
  const parts = [];
  for (const block of blocksOf(entry)) {
    if (block.type === 'text') {
      const text = block.text.trim();
      if (!text || (entry.type === 'user' && /^<(system-reminder|local-command|command-)/.test(text) && !text.startsWith('<command-name>'))) continue;
      parts.push(preserve ? withoutBlobs(text) : cut(withoutBlobs(text), TEXT_MAX));
    } else if (block.type === 'image') parts.push('[image]');
    else if (block.type === 'tool_use') parts.push(`[tool call ${block.name}] ${fullTools ? withoutBlobs(JSON.stringify(block.input)) : toolInput(block.input)}`);
    else if (block.type === 'tool_result') parts.push(`[tool result${block.is_error ? ', error' : ''}] ${fullTools ? withoutBlobs(resultText(block.content).trim()) : cut(withoutBlobs(resultText(block.content).trim()), TOOL_RESULT_MAX)}`);
  }
  if (!parts.length) return '';
  const who = entry.isCompactSummary ? 'earlier summary' : entry.type === 'user' ? (parts[0].startsWith('[tool result') ? 'tool' : 'user') : 'assistant';
  return `### ${who}\n${parts.join('\n')}`;
}

// What the chat did with files and tools, collected from the calls themselves so the summary cannot lose them.
export function facts(chain) {
  const edited = new Set();
  const read = new Set();
  const tools = new Set();
  for (const entry of chain) {
    for (const block of blocksOf(entry)) {
      if (block.type !== 'tool_use') continue;
      tools.add(block.name);
      const file = block.input?.file_path || block.input?.notebook_path;
      if (!file) continue;
      if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(block.name)) edited.add(file);
      else if (block.name === 'Read') read.add(file);
    }
  }
  for (const file of edited) read.delete(file);
  return { edited: [...edited], read: [...read].slice(-30), tools: [...tools].sort() };
}

// The budgets, in tokens, for a target window (where the chat goes on) and a compressor window (who summarizes).
// maxPart caps a part's tokens: a local server reads a part of its whole window for half an hour, past its timeout.
export function budgets(targetWindow, compressorWindow = targetWindow, maxPart = Infinity) {
  const summary = Math.min(SUMMARY_MAX, Math.round(targetWindow * SUMMARY_SHARE));
  const tail = Math.round(targetWindow * TAIL_SHARE);
  const output = Math.round(summary * 1.3);
  const chunk = Math.min(maxPart, Math.floor(compressorWindow * MARGIN - summary - output - PROMPT_TOKENS));
  return { summary, tail, output, chunk };
}

// The kept tail: the newest turns that fit, starting at a prompt so no tool call is split from its result. A task
// longer than the tail (a Multi AI member's: one prompt, hundreds of steps) has no prompt there; the tail then starts
// at a step of the agent's (its first entry after a tool result), else the task in progress went into the summary whole.
export function splitTail(chain, tailBudget) {
  let used = 0;
  let start = chain.length;
  let step = chain.length;
  for (let i = chain.length - 1; i >= 0; i--) {
    used += rawTokens(chain[i]);
    if (used > tailBudget) break;
    if (isPrompt(chain[i])) start = i;
    if (chain[i].type === 'assistant' && chain[i - 1]?.type === 'user') step = i;
  }
  if (start === chain.length) start = step;
  return { head: chain.slice(0, start), tail: chain.slice(start).filter((e) => e.type !== 'system') };
}

// Cleaned messages in parts of at most `budget` tokens; a message larger than that is split by lines.
export function chunks(texts, budget) {
  const maxChars = budget * 3;
  const out = [];
  let current = '';
  const flush = () => {
    if (current) out.push(current);
    current = '';
  };
  for (const text of texts) {
    if (current.length + text.length + 2 <= maxChars) {
      current += `${current ? '\n\n' : ''}${text}`;
      continue;
    }
    flush();
    for (let i = 0; i < text.length; i += maxChars) {
      const piece = text.slice(i, i + maxChars);
      if (piece.length === maxChars) out.push(piece);
      else current = piece;
    }
  }
  flush();
  return out;
}

const SYSTEM = `You compress the history of a long coding session between a user and an AI coding agent, so the agent can go on with the work in a smaller context window.
You get the summary written so far and the next part of the conversation. Answer with the whole updated summary and nothing else: no preface, no closing remarks.
Keep what the agent needs to continue: the user's requests and intent in their own words (quote short ones, keep their language), decisions and the reasons for them, the user's corrections and preferences, files and functions that were changed and how, errors met and how they were fixed, commands that matter, what is done and verified, what is not, and the task in progress.
Drop what is no longer true or needed: superseded plans, dead ends that taught nothing, file contents that can be read again. Be specific: paths, names, numbers. Do not invent anything.`;

const TEMPLATE = `Use these sections (Markdown headings):
1. Primary request and intent
2. Key decisions and constraints
3. Files and code (path: what changed and why)
4. Errors and fixes
5. User messages (every user request and correction, in order, short)
6. Done and verified / not done
7. Current work (what was happening at the end of the part, in detail)
8. Next step`;

function prompt(summary, part, index, total, maxTokens) {
  return `${summary ? `<summary-so-far>\n${summary}\n</summary-so-far>\n\n` : ''}<conversation-part number="${index + 1}" of="${total}">\n${part}\n</conversation-part>\n\n${TEMPLATE}\n\nWrite the updated summary of everything up to the end of this part, at most about ${Math.round(maxTokens * 0.75)} words.`;
}

// Strips a reasoning model's thinking from its answer.
const answerText = (text) => text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*<\/think>/, '').trim();

// A part larger than the model can read: the character estimate runs low for dense text (Cyrillic, JSON), so the
// part is split in two and both halves are read instead.
export const TOO_LONG = /prompt is too long|too many (input )?tokens|context.?(length|window)|maximum context|input is too long|exceeds? the (available |model'?s? )?(context|maximum)|reduce the length/i;
// Errors that pass: a busy or restarting server, a rate limit, a dropped connection.
const TRANSIENT = /overloaded|rate.?limit|too many requests|\b(429|500|502|503|529)\b|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|network/i;
// A part the server did not answer in time: asked again it takes as long again, so it is read in halves instead.
const TIMED_OUT = /timed? ?out|timeout|\b(408|504)\b|aborted due to timeout/i;
const SMALLEST_PART = 4000;        // characters: a part this small that is still too long is the model's limit, not ours

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});

// Halves at a message or line break near the middle, so no message is cut mid-line when it can be helped.
function halves(part) {
  const middle = Math.floor(part.length / 2);
  const at = [part.lastIndexOf('\n\n### ', middle), part.lastIndexOf('\n', middle)].find((i) => i > part.length / 4) ?? middle;
  return [part.slice(0, at), part.slice(at).replace(/^\n+/, '')];
}

// What the user asked in a part, for when the model gives no summary of it at all.
const userLines = (part) => part.split(/\n(?=### )/).filter((m) => m.startsWith('### user')).map((m) => cut(m.replace(/^### user\n/, '').trim(), 600));

// Summarizes `chain` with `ask({ system, prompt, maxTokens, signal })` → text. onProgress({ step, total }).
// Every part is read: one too long for the model is split, a passing error is retried, and an empty answer is
// asked again with more room before the user's own requests of that part stand in for its summary.
// keepTail: false summarizes the whole chain (the caller keeps its own tail).
export async function summarize(chain, { targetWindow, compressorWindow, maxPart, ask, onProgress, signal, retryDelays = [2000, 6000, 15000], keepTail = true }) {
  const plan = budgets(targetWindow, compressorWindow, maxPart);
  if (plan.chunk < 2000) throw new Error('The compressing AI\'s context window is too small for this target.');
  const { head, tail } = keepTail ? splitTail(chain, plan.tail) : { head: chain, tail: [] };
  const texts = head.map((entry) => cleanMessage(entry, { preserve: true, fullTools: false })).filter(Boolean);
  const parts = chunks(texts, plan.chunk);
  const summaryChars = Math.round(plan.summary * 1.5 * 3);
  let summary = '';
  const request = async (part, index, maxTokens) => {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        return answerText(await ask({ system: SYSTEM, prompt: prompt(summary, part, index, parts.length, plan.summary), maxTokens, signal }));
      } catch (error) {
        if (signal?.aborted || TOO_LONG.test(error.message) || TIMED_OUT.test(error.message) || !TRANSIENT.test(error.message) || attempt >= retryDelays.length) throw error;
        await wait(retryDelays[attempt], signal);
      }
    }
  };
  for (let i = 0; i < parts.length; i++) {
    signal?.throwIfAborted();
    onProgress?.({ step: i + 1, total: parts.length });
    let answer;
    try {
      answer = await request(parts[i], i, plan.output);
      if (!answer) answer = await request(parts[i], i, plan.output * 2);
    } catch (error) {
      if (signal?.aborted || !(TOO_LONG.test(error.message) || TIMED_OUT.test(error.message)) || parts[i].length <= SMALLEST_PART) throw error;
      parts.splice(i, 1, ...halves(parts[i]));
      i--;
      continue;
    }
    if (!answer) {
      const asked = userLines(parts[i]);
      answer = [summary, asked.length && `User messages in part ${i + 1} (the AI gave no summary of it):\n${asked.map((line) => `- ${line}`).join('\n')}`].filter(Boolean).join('\n\n');
    }
    // A model that ignores the length asked for would push the chat past its window.
    summary = cut(answer, summaryChars);
  }
  return { summary, head, tail, parts: parts.length, headTokens: tokensOf(texts.join('\n\n').length) };
}

// The summary message as Claude Code writes it after its own compaction.
export function summaryMessage({ summary, facts: f, transcript, keptTail }) {
  const lines = [
    'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
    '',
  ];
  if (f.tools.length) lines.push(`<tools-used-before-summary>${f.tools.join(', ')}</tools-used-before-summary>`);
  lines.push('Summary:', summary || '(The earlier part of the conversation had nothing to summarize.)');
  if (f.edited.length) lines.push('', `Files edited before the summary: ${f.edited.slice(-60).join(', ')}`);
  if (f.read.length) lines.push(`Files read before the summary: ${f.read.join(', ')}`);
  lines.push(
    '',
    `If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: ${transcript}`,
    'Continue the conversation from where it left off without asking the user any further questions. Resume directly — do not acknowledge the summary, do not recap what was happening, do not preface with "I\'ll continue" or similar. Pick up the last task as if the break never happened.',
  );
  if (keptTail) lines.push('', 'The messages after this summary are the most recent messages from before compaction, kept verbatim. The summary was written without seeing them, so something it says has not happened yet may already have happened in them.');
  return lines.join('\n');
}

// Appends the compaction to a chat file: a boundary, the summary, and the tail hung under the summary.
export function appendCompaction(file, { chain, tail, text, preTokens, postTokens, durationMs, inPlace = false }) {
  const last = chain[chain.length - 1];
  const common = {
    isSidechain: false, userType: last.userType || 'external', entrypoint: last.entrypoint, cwd: last.cwd,
    sessionId: last.sessionId, version: last.version, gitBranch: last.gitBranch,
  };
  const boundaryId = crypto.randomUUID();
  const summaryId = crypto.randomUUID();
  const now = Date.now();
  const kept = tail.map((e) => e.uuid);
  const boundary = {
    parentUuid: null, logicalParentUuid: last.uuid, ...common, type: 'system', subtype: 'compact_boundary',
    content: 'Conversation compacted', level: 'info',
    compactMetadata: {
      trigger: 'manual', preTokens, postTokens, cumulativeDroppedTokens: Math.max(0, preTokens - postTokens), durationMs,
      ...(inPlace && { modelLoomInPlace: true }),
      ...(kept.length && {
        preservedSegment: { headUuid: kept[0], anchorUuid: summaryId, tailUuid: kept[kept.length - 1] },
        preservedMessages: { anchorUuid: summaryId, uuids: kept, allUuids: kept },
      }),
    },
    uuid: boundaryId, timestamp: new Date(now).toISOString(),
  };
  const summary = {
    parentUuid: boundaryId, ...common, type: 'user', isVisibleInTranscriptOnly: true, isCompactSummary: true,
    message: { role: 'user', content: text }, uuid: summaryId, timestamp: new Date(now + 1).toISOString(),
  };
  fs.appendFileSync(file, `${JSON.stringify(boundary)}\n${JSON.stringify(summary)}\n`);
  return { boundaryId, summaryId };
}

// The whole compression of one chat file (a fork made for it). Returns the token counts before and after.
export async function compressFile(file, { transcript, targetWindow, compressorWindow, maxPart, ask, onProgress, signal, retryDelays, inPlace }) {
  const started = Date.now();
  const chain = activeChain(readChat(file));
  if (!chain.length) throw new Error('The chat has no messages.');
  const preTokens = chain.reduce((sum, e) => sum + rawTokens(e), 0);
  const { summary, head, tail, parts } = await summarize(chain, { targetWindow, compressorWindow, maxPart, ask, onProgress, signal, retryDelays });
  signal?.throwIfAborted();
  const text = summaryMessage({ summary, facts: facts(head), transcript, keptTail: tail.length > 0 });
  const postTokens = tokensOf(text.length) + tail.reduce((sum, e) => sum + rawTokens(e), 0);
  appendCompaction(file, { chain, tail, text, preTokens, postTokens, durationMs: Date.now() - started, inPlace });
  return { preTokens, postTokens, parts, keptMessages: tail.length };
}
