import fs from 'node:fs';
import path from 'node:path';

export const isCodexChat = id => /^codex-[0-9a-f-]{36}$/.test(id || '');
export class CodexHistory {
  constructor(root) { this.root = root; }
  file(id) {
    if (!isCodexChat(id)) throw new Error('Invalid Codex chat id');
    return path.join(this.root, `${id}.json`);
  }
  read(id) { try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); } catch { return null; } }
  save(chat) {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const target = this.file(chat.sessionId);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(chat), { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  }
  append(id, cwd, event, hidden = false) {
    const chat = this.read(id) || { sessionId: id, cwd, messages: [], hidden, origin: 'agent-desk', store: 'codex', usedHere: true };
    const time = Date.now();
    chat.messages.push({ ...event, time, response: event.message?.id || '' });
    if (!chat.firstPrompt && event.type === 'user') {
      chat.firstPrompt = typeof event.message.content === 'string' ? event.message.content : event.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n');
    }
    chat.lastModified = time;
    this.save(chat);
  }
  list(cwd, { includeHidden = false } = {}) {
    if (!fs.existsSync(this.root)) return [];
    return fs.readdirSync(this.root).filter(f => f.endsWith('.json')).flatMap(file => {
      const chat = this.read(file.slice(0, -5));
      if (!chat || (chat.hidden && !includeHidden) || !chat.messages.length || (cwd && path.resolve(chat.cwd) !== path.resolve(cwd))) return [];
      const { messages, tokenUsage, ...info } = chat;
      return [{ ...info, customTitle: chat.title, summary: chat.title || chat.firstPrompt?.slice(0, 100), tag: chat.archived ? 'archived' : null }];
    }).sort((a, b) => b.lastModified - a.lastModified);
  }
  update(id, fields) {
    const chat = this.read(id);
    if (!chat) throw new Error('Codex chat not found');
    this.save({ ...chat, ...fields });
  }
}
