import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { activeChain, readChat } from '../src/compress.js';
import { claudeEntries, codexItems, projectDir, writeClaudeChat } from '../src/transcript.js';

const codexMessages = [
  { type: 'user', uuid: 'u1', time: 1000, message: { role: 'user', content: 'Fix the bug' } },
  { type: 'assistant', uuid: 'a1', message: { id: 'item1', role: 'assistant', model: 'gpt', content: [{ type: 'text', text: 'Reading' }] } },
  { type: 'assistant', uuid: 'a2', message: { id: 'tool-call.1', role: 'assistant', content: [{ type: 'tool_use', id: 'call.1', name: 'Read', input: { file_path: 'a.js' } }] } },
  { type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call.1', content: [{ type: 'text', text: 'code' }, { type: 'image', data: 'AAA', mimeType: 'image/png' }] }] } },
  { type: 'assistant', uuid: 'a3', message: { id: 'tool-x', role: 'assistant', content: [{ type: 'tool_use', id: 'lost', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', uuid: 'c1', message: { role: 'user', content: 'This session is being continued from a previous conversation (Codex compacted the context to fit the window)' } },
  { type: 'assistant', uuid: 'a4', message: { id: 'item2', role: 'assistant', content: [{ type: 'text', text: 'Done' }] } },
];

test('a Codex chat becomes a linked Claude chat; unpaired tool calls become text', () => {
  const entries = claudeEntries(codexMessages, { sessionId: 's', cwd: '/p' });
  assert.equal(entries.length, 6);                                   // the compaction notice is dropped
  for (let i = 1; i < entries.length; i++) assert.equal(entries[i].parentUuid, entries[i - 1].uuid);
  assert.equal(entries[0].parentUuid, null);
  const call = entries[2].message.content[0];
  assert.deepEqual(call, { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'a.js' } });
  const result = entries[3].message.content[0];
  assert.equal(result.tool_use_id, 'call_1');
  assert.deepEqual(result.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } });
  assert.match(entries[4].message.content[0].text, /^\[tool call Bash\]/);
  assert.equal(entries[5].message.type, 'message');
  assert.ok(entries.every((e) => e.sessionId === 's' && e.cwd === '/p'));
});

test('the written chat is read back as one active chain', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-transcript-'));
  const { sessionId, file } = writeClaudeChat(dir, { messages: codexMessages, cwd: '/Users/x/My Project', title: 'T' });
  assert.equal(path.dirname(file), path.join(dir, 'projects', '-Users-x-My-Project'));
  assert.equal(path.basename(file), `${sessionId}.jsonl`);
  const lines = readChat(file);
  assert.deepEqual(lines.at(-1), { type: 'custom-title', customTitle: 'T', sessionId });
  assert.equal(activeChain(lines).length, 6);
});

test('a long project path keeps an existing shortened folder', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-transcript-'));
  const cwd = `/${'a'.repeat(250)}`;
  const existing = `${cwd.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-abc123`;
  fs.mkdirSync(path.join(dir, 'projects', existing), { recursive: true });
  assert.equal(projectDir(dir, cwd), path.join(dir, 'projects', existing));
});

test('a Claude chain becomes Codex messages without silently dropping history', () => {
  const chain = [
    { type: 'user', message: { content: 'old question '.repeat(300) } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: 'old answer' }] } },
    { type: 'user', message: { content: 'new question' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'b.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'file text' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'new answer' }] } },
  ];
  const all = codexItems(chain, { budget: 100000, transcript: '/t.jsonl' });
  assert.equal(all.length, 6);
  assert.equal(all[0].content[0].type, 'input_text');
  assert.equal(all[1].content[0].type, 'output_text');
  assert.doesNotMatch(all[1].content[0].text, /###|x$/);
  const small = codexItems(chain, { budget: 60, transcript: '/t.jsonl' });
  assert.deepEqual(small, all, 'the converter never decides which messages to discard');
});

test('long text, tool inputs and image sources survive transfer', () => {
  const text = 'A'.repeat(6500) + 'CRITICAL_MIDDLE' + 'B'.repeat(6500);
  const items = codexItems([
    { type: 'user', message: { content: [{ type: 'text', text }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { content: text } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: text }] } },
  ]);
  assert.ok(items[0].content[0].text.includes(text));
  assert.equal(items[1].content[0].image_url, 'data:image/png;base64,AAA');
  assert.ok(items[2].content[0].text.includes(text));
  assert.ok(items[3].content[0].text.includes(text));
});
