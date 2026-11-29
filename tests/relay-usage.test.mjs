import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { watchUsage } from '../src/relay.js';

test('the server\'s prompt size is read from a streamed answer split anywhere', async () => {
  const answer = new PassThrough();
  const got = new Promise((resolve) => watchUsage(answer, resolve));
  const text = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1200,"cache_read_input_tokens":150000,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n'
    + 'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":800}}\n\n';
  for (let i = 0; i < text.length; i += 37) answer.write(text.slice(i, i + 37));
  answer.end();
  assert.equal(await got, 151200);
});

test('an answer without usage reports nothing', async () => {
  const answer = new PassThrough();
  let called = false;
  watchUsage(answer, () => { called = true; });
  answer.end('{"type":"error"}');
  await new Promise((r) => setImmediate(r));
  assert.equal(called, false);
});

test('the speed log records first byte, total time, tokens and decode speed of an answer', async () => {
  const { timeAnswer } = await import('../src/relay.js');
  const answer = new PassThrough();
  answer.statusCode = 200;
  const logged = new Promise((resolve) => timeAnswer(answer, { kind: 'agent', running: 1, chat: 'abc' }, resolve));
  answer.write('event: message_start\ndata: {"message":{"usage":{"input_tokens":500,"cache_read_input_tokens":90000,"output_tokens":1}}}\n\n');
  await new Promise((r) => setTimeout(r, 30));
  answer.end('event: message_delta\ndata: {"usage":{"output_tokens":3000}}\n\n');
  const entry = await logged;
  assert.equal(entry.kind, 'agent');
  assert.equal(entry.prompt, 90500);
  assert.equal(entry.cached, 90000);
  assert.equal(entry.output, 3000);
  assert.ok(entry.totalMs >= entry.firstByteMs && entry.totalMs >= 25);
  assert.ok(entry.decodePerSec > 0);
});

test('the speed log tells prompt reading (first token) from the first byte, and records why the reply stopped', async () => {
  const { timeAnswer } = await import('../src/relay.js');
  const answer = new PassThrough();
  answer.statusCode = 200;
  const logged = new Promise((resolve) => timeAnswer(answer, { kind: 'agent' }, resolve));
  answer.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":130000,"output_tokens":1}}}\n\n');
  await new Promise((r) => setTimeout(r, 40));
  const tail = 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n'
    + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":32000}}\n\n';
  for (let i = 0; i < tail.length; i += 23) answer.write(tail.slice(i, i + 23));
  answer.end();
  const entry = await logged;
  assert.ok(entry.firstByteMs < 20, `first byte ${entry.firstByteMs}`);
  assert.ok(entry.firstTokenMs >= 35, `first token ${entry.firstTokenMs}`);
  assert.equal(entry.stopReason, 'max_tokens');
});

test('a reply gets room past Claude Code\'s 32000 as far as the window allows, never less than asked', async () => {
  const { withReplyRoom, REPLY_CAP } = await import('../src/relay.js');
  // 50k characters of prompt (~20k tokens at 2.5) in a 200k window: the full cap.
  assert.equal(withReplyRoom({ max_tokens: 32000 }, 200000, 50000).max_tokens, REPLY_CAP);
  // 130k-token prompt (325k characters): 200000 − 130000 − 4000 = 66000 → still the cap.
  assert.equal(withReplyRoom({ max_tokens: 32000 }, 200000, 325000).max_tokens, 64000);
  // 150k-token prompt: only what fits, 46000.
  assert.equal(withReplyRoom({ max_tokens: 32000 }, 200000, 375000).max_tokens, 46000);
  // A nearly full window keeps what Claude Code asked for (compaction makes room, not this).
  assert.equal(withReplyRoom({ max_tokens: 32000 }, 200000, 450000).max_tokens, 32000);
  // A small request (a title) and an unknown window are left alone.
  assert.equal(withReplyRoom({ max_tokens: 32000 }, 0, 1000).max_tokens, 32000);
  assert.equal(withReplyRoom({}, 200000, 1000).max_tokens, undefined);
});

test('an answer that sends its headers only at the end (a summary) is timed from when the request left', async () => {
  const { timeAnswer } = await import('../src/relay.js');
  const answer = new PassThrough();
  answer.statusCode = 200;
  const logged = new Promise((resolve) => timeAnswer(answer, { kind: 'summary' }, resolve, Date.now() - 158000));
  answer.end('{"content":[{"type":"text","text":"S"}],"usage":{"input_tokens":22000,"output_tokens":7257}}');
  const entry = await logged;
  assert.ok(entry.totalMs >= 158000, `total ${entry.totalMs}`);
  assert.ok(entry.firstByteMs >= 158000);
  assert.equal(entry.output, 7257);
});
