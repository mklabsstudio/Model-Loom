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

test('a part too long for the model is split and every half is read', async t => {
  const file = fixture(t, Array.from({ length: 3000 }, (_, i) => `line ${i} ${i === 1500 ? 'MIDDLE_FACT' : ''}`).join('\n'));
  const sizes = [];
  const result = await fitChat(file, { targetWindow: 16000, transcript: file, retryDelays: [], ask: async ({ prompt }) => {
    sizes.push(prompt.length);
    if (prompt.length > 12000) throw Error('prompt is too long: 9000 tokens > 8192 maximum');
    return prompt.includes('MIDDLE_FACT') ? 'Summary with MIDDLE_FACT' : 'Summary';
  } });
  assert.equal(result.compressed, true);
  assert.ok(sizes.some(size => size > 12000) && sizes.some(size => size <= 12000), 'rejected first, then split');
  assert.match(JSON.stringify(activeChain(readChat(file))), /MIDDLE_FACT|User messages/);
});

test('passing errors are retried; other errors and the smallest too-long part still fail', async t => {
  const file = fixture(t, 'X'.repeat(70000));
  let calls = 0;
  await fitChat(file, { targetWindow: 16000, transcript: file, retryDelays: [0, 0], ask: async () => {
    if (++calls < 3) throw Error('529 overloaded_error');
    return 'Summary';
  } });
  assert.ok(calls >= 3);
  const other = fixture(t, 'Y'.repeat(70000));
  const before = fs.readFileSync(other, 'utf8');
  await assert.rejects(fitChat(other, { targetWindow: 16000, retryDelays: [0], ask: async () => { throw Error('invalid x-api-key'); } }), /api-key/);
  await assert.rejects(fitChat(other, { targetWindow: 16000, retryDelays: [0], ask: async () => { throw Error('prompt is too long'); } }), /too long/);
  assert.equal(fs.readFileSync(other, 'utf8'), before);
});

test('an empty answer is asked again with more room, then the user requests stand in for it', async t => {
  const file = fixture(t, 'USER_GOAL ' + 'Z'.repeat(70000));
  const room = [];
  await fitChat(file, { targetWindow: 16000, transcript: file, retryDelays: [], ask: async ({ maxTokens }) => { room.push(maxTokens); return '<think>only thinking</think>'; } });
  assert.ok(room.some(tokens => tokens === room[0] * 2));
  const chain = JSON.stringify(activeChain(readChat(file)));
  assert.match(chain, /USER_GOAL/);
  assert.match(chain, /the AI gave no summary/);
});

test('a summary longer than asked is cut so the chat fits in one pass', async t => {
  const file = fixture(t, 'W'.repeat(70000));
  const result = await fitChat(file, { targetWindow: 16000, transcript: file, retryDelays: [], ask: async () => 'S'.repeat(200000) });
  assert.equal(result.compressed, true);
  assert.equal(result.passes, 1);
});

test('a turn ended by a full context window is recognized, other errors are not', async () => {
  const { isContextOverflow } = await import('../src/context-compression.js');
  assert.equal(isContextOverflow({ type: 'result', is_error: true, result: 'Prompt is too long', terminal_reason: 'prompt_too_long' }), true);
  assert.equal(isContextOverflow({ type: 'result', is_error: true, result: 'the request exceeds the available context size, try increasing it' }), true);
  assert.equal(isContextOverflow({ type: 'result', is_error: true, result: 'context_length_exceeded' }), true);
  assert.equal(isContextOverflow({ type: 'result', is_error: true, result: 'Overloaded' }), false);
  assert.equal(isContextOverflow({ type: 'result', is_error: false, result: 'The prompt is too long, so I split it.' }), false);
  assert.equal(isContextOverflow({ type: 'assistant', is_error: true, result: 'Prompt is too long' }), false);
});

test('main compresses and continues an overflowed turn once, and the user\'s message re-arms it', () => {
  const main = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  assert.match(main, /const recovers = !session\.overflowRecovered[\s\S]*isContextOverflow\(event\) && recovers/);
  assert.match(main, /next\.overflowRecovered = true;[\s\S]*next\.send\(OVERFLOW_CONTINUE\)/);
  assert.match(main, /session\.overflowRecovered = false;[\s\S]*return session\.send\(text, attachments[,)]/);
});

test('a part the server does not answer in time is read in halves, not asked again', async t => {
  const file = fixture(t, Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n'));
  const prompts = [];
  const result = await fitChat(file, { targetWindow: 16000, transcript: file, retryDelays: [0, 0, 0], ask: async ({ prompt }) => {
    prompts.push(prompt);
    if (prompt.length > 12000) throw Error('The operation was aborted due to timeout');
    return 'Summary';
  } });
  assert.equal(result.compressed, true);
  assert.equal(new Set(prompts).size, prompts.length, 'a timed-out part is never sent again as it was');
  assert.ok(prompts.some((p) => p.length > 12000) && prompts.some((p) => p.length <= 12000));
});

test('maxPart caps the parts sent to the compressing AI', async t => {
  const file = fixture(t, Array.from({ length: 6000 }, (_, i) => `line ${i}`).join('\n'));
  const sizes = [];
  const progress = [];
  const ask = async ({ prompt }) => { sizes.push(prompt.length); return 'Summary'; };
  await fitChat(file, { targetWindow: 16000, transcript: file, retryDelays: [], ask });
  const uncapped = sizes.splice(0).length;
  const other = fixture(t, Array.from({ length: 6000 }, (_, i) => `line ${i}`).join('\n'));
  await fitChat(other, { targetWindow: 16000, maxPart: 2000, transcript: other, retryDelays: [], onProgress: (step) => progress.push(step), ask });
  assert.ok(sizes.length > uncapped && progress.length === sizes.length, `${sizes.length} parts capped, ${uncapped} not`);
  assert.ok(Math.max(...sizes) < 2000 * 3 + 6000, 'every part within the cap');
});
