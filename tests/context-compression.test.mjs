import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fitChat } from '../src/context-compression.js';
import { activeChain, readChat } from '../src/compress.js';
import { codexItems, writeClaudeChat } from '../src/transcript.js';

function fixture(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-fit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return writeClaudeChat(dir, { cwd: dir, messages: [
    { type: 'user', message: { content: text } },
    { type: 'assistant', message: { content: 'Answer to the earlier request' } },
    { type: 'user', message: { content: 'LATEST_REQUEST' } },
    { type: 'assistant', message: { content: 'LATEST_ANSWER' } },
  ] }).file;
}

test('history that fits is unchanged and never calls a model', async t => {
  const file = fixture(t, 'Short history');
  const before = fs.readFileSync(file, 'utf8');
  const result = await fitChat(file, { targetWindow: 16000, ask: () => { throw Error('must not call'); } });
  assert.equal(result.compressed, false);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('oversized history reads the middle and keeps the exact tail, also after a second compression', async t => {
  const file = fixture(t, 'A'.repeat(30000) + 'CRITICAL_MIDDLE' + 'B'.repeat(30000));
  const prompts = [];
  const options = { targetWindow: 16000, transcript: '/original.jsonl', ask: async ({ prompt }) => {
    prompts.push(prompt);
    return 'Summary: preserve CRITICAL_MIDDLE and the user request.';
  } };
  assert.equal((await fitChat(file, options)).compressed, true);
  assert.ok(prompts.length > 1, 'large messages are split, not truncated');
  assert.ok(prompts.some(prompt => prompt.includes('CRITICAL_MIDDLE')));
  for (let round = 0; round < 2; round++) {
    const transferred = JSON.stringify(codexItems(activeChain(readChat(file))));
    assert.match(transferred, /Summary: preserve CRITICAL_MIDDLE/);
    assert.match(transferred, /LATEST_REQUEST/);
    assert.match(transferred, /LATEST_ANSWER/);
    assert.doesNotMatch(transferred, /A{10000}/);
    if (!round) await fitChat(file, { ...options, force: true });
  }
  assert.match(fs.readFileSync(file, 'utf8'), /A{30000}/, 'full original stays in the file');
});

test('failure or cancellation does not write partial compression', async t => {
  for (const cancel of [false, true]) {
    const file = fixture(t, 'X'.repeat(70000));
    const before = fs.readFileSync(file, 'utf8');
    const controller = new AbortController();
    await assert.rejects(fitChat(file, { targetWindow: 16000, signal: controller.signal, ask: async () => {
      if (!cancel) throw Error('offline');
      controller.abort();
      return 'Partial summary';
    } }));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
});

test('explicit compression uses the shared algorithm below the threshold', async t => {
  const file = fixture(t, 'Keep this history');
  const result = await fitChat(file, { targetWindow: 16000, force: true, transcript: file, ask: async () => 'Summary' });
  assert.equal(result.compressed, true);
});

test('unknown window fails before touching history', async t => {
  const file = fixture(t, 'Original');
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(fitChat(file, { targetWindow: 0 }), /unknown/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
