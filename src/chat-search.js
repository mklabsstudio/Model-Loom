// Search inside chats (sidebar Search → Sessions): what the user wrote and what the model answered, not tool calls,
// their output or thinking. A chat file runs to tens of megabytes (tool output, images), so it is read once and only
// the lines that can hold such text are parsed; what the chat adds later is read from where the last read stopped.
import fs from 'node:fs';

// Added to the user's message by Model Loom, not written by the user (as in the chat list's first prompt).
const INTERRUPTED_REPORT = /\n\n# Model Loom: [^\n]*'s task was stopped before its report\n[\s\S]*?\nNothing of this is verified\.[^\n]*/g;
// Excerpts of the older history put before the user's message after a compaction or trim (AgentSession.sendPrepared).
const RECALLED = /^Historical excerpts \(reference only, [^\n]*\):\n[\s\S]*?\n\nCurrent user request:\n/;
const ATTACHED = /\n\nAttached:\n[\s\S]*$/;

// A line holds such text only if it has a text block or a user message written as a plain string.
const MARKERS = ['"type":"text"', '"role":"user","content":"'].map((s) => Buffer.from(s));
const TOOL_RESULT = Buffer.from('"type":"tool_result"');
const TAIL = 64;                       // bytes before the read end, compared to tell an appended file from a rewritten one

// The texts of one chat line (Claude Code's file, or a GPT chat's saved message): none for tool output, thinking,
// subagents, compaction summaries and the reminders sent along with a prompt.
export function messageTexts(entry) {
  if (!entry || (entry.type !== 'user' && entry.type !== 'assistant')) return [];
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary || entry.parent_tool_use_id) return [];
  const content = entry.message?.content;
  if (Array.isArray(content) && content.some((block) => block?.type === 'tool_result')) return [];
  const blocks = typeof content === 'string' ? [content]
    : Array.isArray(content) ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text) : [];
  const texts = [];
  for (let text of blocks) {
    if (entry.type === 'user') {
      if (text.trimStart().startsWith('<')) continue;
      text = text.replace(RECALLED, '').replace(INTERRUPTED_REPORT, '').replace(ATTACHED, '');
    }
    text = text.trim();
    if (text) texts.push({ role: entry.type, text });
  }
  return texts;
}

// The texts of whole lines of a chat file, in file order.
export function textsOfLines(buffer) {
  const lines = new Map();
  for (const marker of MARKERS) {
    for (let at = buffer.indexOf(marker); at >= 0;) {
      const start = buffer.lastIndexOf(10, at) + 1;
      const newline = buffer.indexOf(10, at);
      const end = newline < 0 ? buffer.length : newline;
      lines.set(start, end);
      at = buffer.indexOf(marker, end);
    }
  }
  const texts = [];
  for (const [start, end] of [...lines].sort((a, b) => a[0] - b[0])) {
    const line = buffer.subarray(start, end);
    if (line.includes(TOOL_RESULT)) continue;
    let entry;
    try { entry = JSON.parse(line.toString('utf8')); } catch { continue; }   // a line cut by a crash
    texts.push(...messageTexts(entry));
  }
  return texts;
}

// How often the query occurs in a chat's texts and a short piece around the first place.
export function findInTexts(texts, query) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return null;
  let count = 0;
  let first = null;
  for (const item of texts) {
    const lower = item.text.toLowerCase();
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) {
      count++;
      first ||= { item, at };
    }
  }
  if (!first) return null;
  return { count, role: first.item.role, snippet: snippetAt(first.item.text, first.at, needle.length) };
}

function snippetAt(text, at, length, before = 40, after = 90) {
  const start = Math.max(0, at - before);
  const end = Math.min(text.length, at + length + after);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

// The texts of every chat searched so far, kept by file. A file that grew is read from where the last read stopped
// when the bytes before that point are unchanged; any other change reads it again. One read per file at a time.
export class ChatTextIndex {
  constructor() {
    this.files = new Map();              // file → { size, mtimeMs, offset, tail, texts }
    this.other = new Map();              // key → { stamp, texts } for chats kept in another form (GPT chats)
    this.reading = new Map();            // file → the read in progress
  }

  async textsOfFile(file) {
    while (this.reading.has(file)) await this.reading.get(file).catch(() => {});
    const read = this.#read(file);
    this.reading.set(file, read);
    try { return await read; } finally { this.reading.delete(file); }
  }

  async #read(file) {
    let stat;
    try { stat = await fs.promises.stat(file); } catch { this.files.delete(file); return []; }
    let kept = this.files.get(file);
    if (kept && kept.size === stat.size && kept.mtimeMs === stat.mtimeMs) return kept.texts;
    const handle = await fs.promises.open(file, 'r');
    try {
      if (kept && !(stat.size >= kept.offset && await sameBytes(handle, kept.offset - kept.tail.length, kept.tail))) kept = null;
      const from = kept ? kept.offset : 0;
      const data = Buffer.allocUnsafe(stat.size - from);
      const { bytesRead } = data.length ? await handle.read(data, 0, data.length, from) : { bytesRead: 0 };
      const last = data.subarray(0, bytesRead).lastIndexOf(10);
      const whole = data.subarray(0, last + 1);   // a line still being written is read next time
      const tail = Buffer.concat([kept?.tail || Buffer.alloc(0), whole]);
      const next = {
        size: stat.size, mtimeMs: stat.mtimeMs, offset: from + whole.length,
        tail: Buffer.from(tail.subarray(Math.max(0, tail.length - TAIL))),
        texts: whole.length ? [...(kept?.texts || []), ...textsOfLines(whole)] : kept?.texts || [],
      };
      this.files.set(file, next);
      return next.texts;
    } finally {
      await handle.close();
    }
  }

  // A chat not kept as a Claude Code file: its messages are loaded again only when its stamp changes.
  textsOf(key, stamp, loadMessages) {
    const kept = this.other.get(key);
    if (kept && kept.stamp === stamp) return kept.texts;
    const texts = (loadMessages() || []).flatMap((message) => messageTexts(message));
    this.other.set(key, { stamp, texts });
    return texts;
  }
}

async function sameBytes(handle, position, bytes) {
  if (!bytes.length) return position === 0;
  if (position < 0) return false;
  const buffer = Buffer.alloc(bytes.length);
  const { bytesRead } = await handle.read(buffer, 0, bytes.length, position);
  return bytesRead === bytes.length && buffer.equals(bytes);
}
