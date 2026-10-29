// One chat on another engine: a GPT (Codex) chat goes on as a Claude Code chat and the other way round.
// Codex keeps its history in Model Loom's own JSON (codex-history.js) in the SDK message shape; Claude Code in a
// .jsonl file per chat. A Codex chat becomes a new .jsonl file; a Claude chat becomes the history Codex is given
// (thread/inject_items) before its first turn, cleaned like a chat for compression (compress.js cleanMessage).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanMessage, tokensOf } from './compress.js';

// The notice codex-query.js writes when Codex compacts: Claude reads the whole history instead.
const CODEX_COMPACTION = /^This session is being continued from a previous conversation \(Codex compacted/;

// Claude Code's folder for a project's chats (its own rule: every other character a dash, long paths shortened
// with a hash that is not reproduced here, so an existing folder with that start is taken).
export function projectDir(configDir, cwd) {
  const projects = path.join(configDir, 'projects');
  let resolved = path.resolve(cwd);
  try { resolved = fs.realpathSync(resolved); } catch { /* A saved project's folder may be offline. */ }
  const name = resolved.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= 200) return path.join(projects, name);
  const start = `${name.slice(0, 200)}-`;
  const found = fs.existsSync(projects) && fs.readdirSync(projects).find((dir) => dir.startsWith(start));
  return path.join(projects, found || `${start}${crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 8)}`);
}

const blocks = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
const toolId = (id) => String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_') || crypto.randomUUID();
// A tool result's parts as Claude takes them: MCP images ({ data, mimeType }) become image blocks.
const resultPart = (part) => (part.type === 'image' && part.data
  ? { type: 'image', source: { type: 'base64', media_type: part.mimeType || 'image/png', data: part.data } }
  : part.type === 'text' || part.type === 'image' ? part : { type: 'text', text: JSON.stringify(part) });

// The .jsonl lines of a Claude Code chat with a Codex chat's messages. A tool call without its result (an
// interrupted turn), or the other way round, becomes text: Claude refuses an unpaired one.
export function claudeEntries(messages, { sessionId, cwd, gitBranch = '' }) {
  const kept = messages.filter((m) => (m.type === 'user' || m.type === 'assistant') && m.message
    && !(m.type === 'user' && typeof m.message.content === 'string' && CODEX_COMPACTION.test(m.message.content)));
  const calls = new Set();
  const results = new Set();
  for (const m of kept) {
    for (const b of blocks(m.message.content)) {
      if (b.type === 'tool_use') calls.add(toolId(b.id));
      if (b.type === 'tool_result') results.add(toolId(b.tool_use_id));
    }
  }
  const entries = [];
  let parentUuid = null;
  let time = Date.now() - kept.length;
  for (const m of kept) {
    const content = blocks(m.message.content).flatMap((b) => {
      if (b.type === 'text') return b.text ? [b] : [];
      if (b.type === 'image') return [resultPart(b)];
      if (b.type === 'tool_use') {
        const id = toolId(b.id);
        return results.has(id) ? [{ type: 'tool_use', id, name: b.name, input: b.input || {} }] : [{ type: 'text', text: `[tool call ${b.name}] ${JSON.stringify(b.input || {})}` }];
      }
      if (b.type === 'tool_result') {
        const id = toolId(b.tool_use_id);
        const parts = blocks(b.content).map(resultPart);
        return calls.has(id) ? [{ type: 'tool_result', tool_use_id: id, content: parts, ...(b.is_error && { is_error: true }) }]
          : [{ type: 'text', text: `[tool result] ${parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n')}` }];
      }
      return [];
    });
    if (!content.length) continue;
    const uuid = crypto.randomUUID();
    const timestamp = new Date(Math.max(m.time || 0, ++time)).toISOString();
    const message = m.type === 'assistant'
      ? { id: m.message.id || `msg_${uuid}`, type: 'message', role: 'assistant', model: m.message.model || '', content, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }
      : { role: 'user', content };
    entries.push({ parentUuid, isSidechain: false, userType: 'external', cwd, sessionId, gitBranch, type: m.type, message, uuid, timestamp });
    parentUuid = uuid;
  }
  return entries;
}

// Writes a Codex chat as a new Claude Code chat in configDir. Returns its id and file.
export function writeClaudeChat(configDir, { messages, cwd, title, gitBranch }) {
  const sessionId = crypto.randomUUID();
  const entries = claudeEntries(messages, { sessionId, cwd, gitBranch });
  if (!entries.length) throw new Error('The chat has no messages to carry over.');
  if (title) entries.push({ type: 'custom-title', customTitle: title, sessionId });
  const dir = projectDir(configDir, cwd);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
  return { sessionId, file };
}

// Carry the entire active history. Size checks and summarization happen before conversion, never here.
export function codexItems(chain) {
  const items = [];
  const image = (b) => {
    const source = b.source;
    const url = source?.type === 'base64' ? `data:${source.media_type};base64,${source.data}`
      : source?.url || (b.data ? `data:${b.mimeType || 'image/png'};base64,${b.data}` : '');
    if (!url) throw new Error('Cannot transfer an image without its source.');
    items.push({ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: url }] });
  };
  for (const entry of chain) {
    const text = cleanMessage(entry, { preserve: true }).replace(/^### [^\n]*\n/, '');
    const role = entry.type === 'assistant' ? 'assistant' : 'user';
    if (text) items.push({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
    for (const b of blocks(entry.message?.content)) {
      if (b.type === 'image') image(b);
      if (b.type === 'tool_result') for (const part of blocks(b.content)) if (part.type === 'image') image(part);
    }
  }
  return items;
}

// Conservative text estimate plus image allowance; binary image data is not text tokens.
export function historyTokens(chain) {
  return chain.reduce((total, entry) => total + tokensOf(cleanMessage(entry, { preserve: true }).length)
    + blocks(entry.message?.content).reduce((sum, b) => sum + (b.type === 'image' ? 1600 : b.type === 'tool_result'
      ? blocks(b.content).filter((part) => part.type === 'image').length * 1600 : 0), 0), 0);
}
