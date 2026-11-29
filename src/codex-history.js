import fs from 'node:fs';
import path from 'node:path';
import { withoutBlobs } from './compress.js';

// A tool's text output keeps no base64 (a file or screenshot read as text, a megabyte each): nobody reads it in the
// window, and Codex gave its model a picture or a cut version of it.
const lean = (event) => {
  const content = event.message?.content;
  if (!Array.isArray(content) || !content.some((b) => b.type === 'tool_result')) return event;
  const part = (p) => (p.type === 'text' && typeof p.text === 'string' ? { ...p, text: withoutBlobs(p.text) } : p);
  return { ...event, message: { ...event.message, content: content.map((b) => (b.type !== 'tool_result' ? b
    : { ...b, content: typeof b.content === 'string' ? withoutBlobs(b.content) : Array.isArray(b.content) ? b.content.map(part) : b.content })) } };
};

export const isCodexChat = id => /^codex-[0-9a-f-]{36}$/.test(id || '');
export class CodexHistory {
  // A chat is a snapshot (<id>.json) and a journal of what came after it (<id>.jsonl): a streamed turn adds every
  // event and a long chat is tens of MB to parse and write again, so an event or a changed field is one line at the
  // journal's end. The journal goes into the snapshot when the turn ends (codex-query saves the chat), when it grows
  // past JOURNAL_MAX, and before anyone gets the file's path (file()), so code and models reading the file see it all.
  static JOURNAL_MAX = 8 * 1024 * 1024;
  constructor(root) { this.root = root; this.infos = null; }
  // The list entries are kept on disk too (list-index.cache, by each file's size and time), so a start does not
  // read every chat: all of them are hundreds of MB, and reading them was most of the memory a start took.
  get indexFile() { return path.join(this.root, 'list-index.cache'); }
  loadIndex() {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(this.indexFile, 'utf8')))); } catch { return new Map(); }
  }
  saveIndex() {
    try {
      fs.writeFileSync(`${this.indexFile}.tmp`, JSON.stringify(Object.fromEntries(this.infos)), { mode: 0o600 });
      fs.renameSync(`${this.indexFile}.tmp`, this.indexFile);
    } catch { /* read again next start */ }
  }
  stamp(file) { try { const s = fs.statSync(file); return `${s.size}:${s.mtimeMs}`; } catch { return null; } }
  snapshot(id) {
    if (!isCodexChat(id)) throw new Error('Invalid Codex chat id');
    return path.join(this.root, `${id}.json`);
  }
  journal(id) { return `${this.snapshot(id).slice(0, -5)}.jsonl`; }
  file(id) { this.settle(id); return this.snapshot(id); }
  entries(id) {
    let text;
    try { text = fs.readFileSync(this.journal(id), 'utf8'); } catch { return []; }
    return text.split('\n').flatMap(line => { try { return line ? [JSON.parse(line)] : []; } catch { return []; } }); // a line cut by a crash
  }
  read(id) {
    let chat;
    try { chat = JSON.parse(fs.readFileSync(this.snapshot(id), 'utf8')); } catch { return null; }
    const entries = this.entries(id);
    if (!entries.length) return chat;
    // A crash between writing the snapshot and removing the journal leaves lines it already holds.
    const known = new Set(chat.messages.map(m => m.uuid).filter(Boolean));
    for (const entry of entries) {
      if (entry.fields) Object.assign(chat, entry.fields);
      if (!entry.message || (entry.message.uuid && known.has(entry.message.uuid))) continue;
      chat.messages.push(entry.message);
      if (entry.message.uuid) known.add(entry.message.uuid);
      chat.lastModified = entry.message.time;
      if (!chat.firstPrompt && entry.firstPrompt) chat.firstPrompt = entry.firstPrompt;
    }
    return chat;
  }
  save(chat) {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const target = this.snapshot(chat.sessionId);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(chat), { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
    fs.rmSync(this.journal(chat.sessionId), { force: true });
  }
  settle(id) {
    if (!fs.existsSync(this.journal(id))) return;
    const chat = this.read(id);
    if (chat) this.save(chat);
    else fs.rmSync(this.journal(id), { force: true });
  }
  write(id, entry) {
    const journal = this.journal(id);
    fs.appendFileSync(journal, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    try { if (fs.statSync(journal).size > CodexHistory.JOURNAL_MAX) this.settle(id); } catch { /* settled already */ }
  }
  append(id, cwd, event, hidden = false) {
    const time = Date.now();
    const message = { ...lean(event), time, response: event.message?.id || '' };
    const firstPrompt = event.type === 'user'
      ? (typeof event.message.content === 'string' ? event.message.content : event.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n'))
      : undefined;
    if (fs.existsSync(this.snapshot(id))) return this.write(id, { message, firstPrompt });
    this.save({ sessionId: id, cwd, messages: [message], hidden, origin: 'agent-desk', store: 'codex', usedHere: true, firstPrompt, lastModified: time });
  }
  // The list reads each snapshot once (kept by its size and time, without the messages) and only the short journal
  // of a chat that changed since.
  list(cwd, { includeHidden = false } = {}) {
    if (!fs.existsSync(this.root)) return [];
    const names = fs.readdirSync(this.root).filter(f => f.endsWith('.json'));
    this.infos ||= this.loadIndex();
    const live = new Set();
    let changed = false;
    const list = names.flatMap(name => {
      const id = name.slice(0, -5);
      if (!isCodexChat(id)) return [];
      const file = this.snapshot(id);
      live.add(file);
      const stamp = `${this.stamp(file)}|${this.stamp(this.journal(id))}`;
      let kept = this.infos.get(file);
      if (!kept || kept.stamp !== stamp) {
        let chat = null;
        if (kept && kept.base === this.stamp(file)) chat = { ...kept.head, messages: kept.count ? [null] : [] };
        else try { chat = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* being written or broken */ }
        changed = true;
        if (!chat) { this.infos.delete(file); return []; }
        const { messages, tokenUsage, ...head } = chat;
        const base = this.stamp(file);
        const info = { ...head };
        let count = messages?.length || 0;
        for (const entry of this.entries(id)) {
          if (entry.fields) { const { tokenUsage: _, ...fields } = entry.fields; Object.assign(info, fields); }
          if (!entry.message) continue;
          count++;
          info.lastModified = entry.message.time;
          if (!info.firstPrompt && entry.firstPrompt) info.firstPrompt = entry.firstPrompt;
        }
        kept = { stamp, base, head, count: messages?.length || 0, empty: !count,
          info: { ...info, customTitle: info.title, summary: info.title || info.firstPrompt?.slice(0, 100), tag: info.archived ? 'archived' : null } };
        this.infos.set(file, kept);
      }
      const { info } = kept;
      if ((info.hidden && !includeHidden) || kept.empty || (cwd && path.resolve(info.cwd) !== path.resolve(cwd))) return [];
      return [{ ...info }];
    });
    for (const file of this.infos.keys()) if (!live.has(file)) { this.infos.delete(file); changed = true; }
    if (changed) this.saveIndex();
    return list.sort((a, b) => b.lastModified - a.lastModified);
  }
  update(id, fields) {
    if (!fs.existsSync(this.snapshot(id))) throw new Error('Codex chat not found');
    this.write(id, { fields });
  }
}
