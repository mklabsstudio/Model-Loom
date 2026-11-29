import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeChain, readChat } from '../src/compress.js';
import { coldHistory, trimChatFile } from '../src/context-compression.js';

// A Claude Code chat file: each assistant block is its own entry, chained by parentUuid.
function chatFile(steps, { endInToolResult = false } = {}) {
  const entries = [];
  let parent = null;
  let n = 0;
  const add = (entry) => {
    const uuid = `u${n++}`;
    entries.push({ uuid, parentUuid: parent, sessionId: 's', timestamp: new Date(Date.UTC(2026, 10, 1, 10, 0, n)).toISOString(), ...entry });
    parent = uuid;
  };
  add({ type: 'user', message: { role: 'user', content: 'Build it' } });
  for (let i = 0; i < steps; i++) {
    const id = `msg_${i}`;
    add({ type: 'assistant', message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: '', signature: 'sig'.repeat(50) }] } });
    add({ type: 'assistant', message: { id, role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: `t${i}`, name: i % 2 ? 'Write' : 'Bash', input: i % 2 ? { file_path: '/a.js', content: 'x'.repeat(5000) } : { command: 'z'.repeat(3000) } }] } });
    if (endInToolResult && i === steps - 1) {
      add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'ok' }] } });
      break;
    }
    add({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: [{ type: 'text', text: 'y'.repeat(9000) }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(50000) } }] }] } });
  }
  if (!endInToolResult) add({ type: 'assistant', message: { id: 'msg_end', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done.' }] } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-cold-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

const blocks = (chain) => chain.flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []));

test('older steps are trimmed, the latest 8 kept whole, every reasoning block removed and the chain stays whole', () => {
  const file = chatFile(20);
  const before = activeChain(readChat(file));
  const result = trimChatFile(file);
  assert.equal(result.changed, true);
  assert.ok(result.after < result.before * 0.6, `${result.after} of ${result.before}`);
  const chain = activeChain(readChat(file));
  assert.equal(chain[0].message.content, 'Build it', 'the chain still reaches the first message');
  assert.equal(chain.length, before.length - 20, 'the 20 reasoning-only entries are gone, nothing else');
  assert.equal(blocks(chain).filter((b) => b.type === 'thinking').length, 0);
  for (const entry of readChat(file)) if (entry.parentUuid) assert.ok(readChat(file).some((e) => e.uuid === entry.parentUuid), 'no dangling parent');
  const results = chain.filter((e) => e.type === 'user' && Array.isArray(e.message.content));
  const old = results.slice(0, 12).flatMap((e) => e.message.content[0].content);
  assert.ok(old.every((p) => p.type === 'text' && p.text.length < 1000), 'old outputs and pictures trimmed');
  assert.equal(results.slice(-7).flatMap((e) => e.message.content[0].content).filter((p) => p.type === 'image').length, 7, 'the latest 8 steps (7 tool steps and the final answer) keep their pictures');
  const writes = chain.filter((e) => e.message?.content?.[0]?.name === 'Write').map((e) => e.message.content[0].input.content);
  assert.ok(writes.slice(0, 6).every((t) => t.startsWith('[')) && writes.slice(-4).every((t) => t.length === 5000));
  const commands = chain.filter((e) => e.message?.content?.[0]?.name === 'Bash').map((e) => e.message.content[0].input.command);
  assert.ok(commands.slice(0, 6).every((c) => c.length < 500 && c.includes('left out')), 'old long commands keep their start');
  assert.ok(commands.slice(-3).every((c) => c.length === 3000), 'the latest steps keep their commands whole');
});

test('a short chat or one stopped inside a tool call is left as it is', () => {
  const short = chatFile(5);
  const text = fs.readFileSync(short, 'utf8');
  assert.equal(trimChatFile(short).changed, false);
  assert.equal(fs.readFileSync(short, 'utf8'), text);
  const open = chatFile(20, { endInToolResult: true });
  assert.equal(trimChatFile(open).changed, false);
});

test('the cache counts as cold on another model or after an hour', () => {
  const chain = activeChain(readChat(chatFile(2)));
  const last = Date.parse(chain.at(-1).timestamp);
  assert.equal(coldHistory(chain, { now: last + 10 * 60 * 1000 }), false);
  assert.equal(coldHistory(chain, { now: last + 61 * 60 * 1000 }), true);
  assert.equal(coldHistory(chain, { modelSwitch: true, model: 'claude-sonnet-5-5', now: last }), true);
  assert.equal(coldHistory(chain, { modelSwitch: true, model: 'claude-opus-5-5', now: last }), false, 'same exact model: the cache may be warm');
  assert.equal(coldHistory(chain, { modelSwitch: true, model: 'opus', now: last }), true, 'an alias cannot be compared');
});
