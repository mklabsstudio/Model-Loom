import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fitChat, trimChatFile } from './context-compression.js';
import { activeChain, readChat } from './compress.js';
import { codexItems } from './transcript.js';

// trimCold: Settings → Trim old steps when the cache is cold. A move to GPT always starts a new thread (no cache), so
// the older steps lose their bulk in the staged copy before the first read; the original chat is never touched.
export async function prepareCodexItems(file, { trimCold = false, ...options } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-codex-transfer-'));
  try {
    const staged = path.join(dir, 'chat.jsonl');
    fs.writeFileSync(staged, fs.readFileSync(file), { mode: 0o600 });
    if (trimCold) trimChatFile(staged);
    await fitChat(staged, { ...options, transcript: file });
    options.signal?.throwIfAborted();
    return codexItems(activeChain(readChat(staged)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Native engine sessions change when a conversation moves between Claude and Codex.
export function conversationFor(links, sessionId) {
  return Object.entries(links || {}).find(([, chat]) => chat.active === sessionId || chat.previous.includes(sessionId))?.[0] || sessionId;
}

// The session a conversation runs in now: a link saved with an earlier session of it (a team member's lead)
// points to the one the chat list shows.
export function activeSessionFor(links, sessionId) {
  return links?.[conversationFor(links, sessionId)]?.active || sessionId;
}

export function continueChat(links, source, target) {
  const id = conversationFor(links, source);
  const chat = links?.[id];
  if (source === target || (chat && chat.active !== source) || links?.[target] || conversationFor(links, target) !== target) return links;
  return { ...links, [id]: { active: target, previous: [...(chat?.previous || []), source] } };
}

export function visibleChats(chats, links) {
  if (!links) return chats;
  const retired = new Set();
  const active = new Map();
  for (const [id, chat] of Object.entries(links)) {
    active.set(chat.active, id);
    for (const sessionId of chat.previous) retired.add(sessionId);
  }
  return chats.filter(chat => !retired.has(chat.sessionId)).map(chat => active.has(chat.sessionId)
    ? { ...chat, conversationId: active.get(chat.sessionId) } : chat);
}
