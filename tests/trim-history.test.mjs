import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trimMarks, trimMessages, trimRequest } from '../src/trim-history.js';
import { historyTokens } from '../src/transcript.js';

const big = 'x'.repeat(30000);
// One step: the assistant thinks, writes a file and reads a screenshot; the tool results come back.
const step = (i) => [
  { role: 'assistant', content: [
    { type: 'thinking', thinking: `plan ${i} `.repeat(500), signature: '' },
    { type: 'tool_use', id: `w${i}`, name: 'Write', input: { file_path: `/p/f${i}.js`, content: `line\n`.repeat(3000) } },
    { type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: `/p/s${i}.png` } },
  ] },
  { role: 'user', content: [
    { type: 'tool_result', tool_use_id: `w${i}`, content: `ok ${big}` },
    { type: 'tool_result', tool_use_id: `r${i}`, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
  ] },
];
const chat = (steps) => [{ role: 'user', content: [{ type: 'text', text: 'Build the game' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'REF' } }] },
  ...Array.from({ length: steps }, (_, i) => step(i)).flat()];

test('a short chat is sent as it is', () => {
  const messages = chat(3);
  assert.equal(trimMessages(messages), messages);
  const request = { model: 'm', messages };
  assert.equal(trimRequest(request), request);
});

test('the older steps of a long chat go without reasoning, file text, long output and pictures; recent ones stay whole', () => {
  const messages = chat(20);
  const sent = trimMessages(messages);
  // A step is about 51k characters: the 5th passes 240k and the first steps are trimmed down to 120k, and so on.
  const steps = sent.filter((m) => m.role === 'assistant');
  const whole = steps.filter((m) => m.content.some((b) => b.type === 'thinking'));
  assert.ok(whole.length >= 8, 'the latest 8 steps stay whole');
  assert.ok(whole.length < 20, 'the older steps are trimmed');
  const old = sent[1];
  assert.match(old.content.find((b) => b.name === 'Write').input.content, /^\[3001 lines written in an earlier step/);
  assert.equal(old.content.find((b) => b.name === 'Write').input.file_path, '/p/f0.js');
  const results = sent[2].content;
  assert.match(results[0].content, /^ok x{597}\n\[29403 more characters/);
  assert.match(results[1].content[0].text, /image looked at in an earlier step/);
  assert.deepEqual(sent[0], messages[0], 'the user\'s own words and pictures stay');
  assert.deepEqual(sent.at(-2), messages.at(-2), 'the latest step stays whole');
  assert.ok(JSON.stringify(sent).length < JSON.stringify(messages).length * 0.7);
});

// How often the start of the request changes while a chat grows step by step: each change costs the prompt cache.
function moves(total, options, build = chat) {
  let count = 0;
  let last = [];
  for (let n = 1; n <= total; n++) {
    const sent = trimMessages(build(n), options).map((m) => JSON.stringify(m));
    if (last.some((text, i) => text !== sent[i])) count++;
    last = sent;
  }
  return count;
}
// Ordinary steps: a short thought, a command, 3k characters of output.
const smallChat = (steps) => [{ role: 'user', content: [{ type: 'text', text: 'Fix the bug' }] }, ...Array.from({ length: steps }, (_, i) => [
  { role: 'assistant', content: [{ type: 'thinking', thinking: `think ${i} `.repeat(40), signature: '' }, { type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `run ${i}` } }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: `b${i}`, content: 'y'.repeat(3000) }] },
]).flat()];

test('the boundary moves by size, not with every few steps: the server keeps its prompt cache in between', () => {
  // 300 steps of 3.6k characters, 1.1M in all. A boundary moving every 8 steps would break the cache about 30 times.
  const unknown = moves(300, undefined, smallChat);
  // Without a known window the trimmed steps themselves reach HIGH near the end, and the boundary falls back to 8 steps.
  assert.ok(unknown > 0 && unknown <= 20, `moves without a known window: ${unknown}`);
  // A 220k-token window: the boundary first moves at 440k characters and frees 220k each time.
  const large = moves(300, { window: 220000 }, smallChat);
  assert.ok(large > 0 && large <= 5, `moves on a 220k window: ${large}`);
  // Steps of 51k characters, 8 whole ones are 410k: past LOW, so the boundary moves 8 steps at a time, not each step.
  const huge = moves(60);
  assert.ok(huge > 0 && huge <= 8, `moves with huge steps: ${huge}`);
  assert.deepEqual(trimMarks(220000), { high: 440000, low: 220000 });
  assert.deepEqual(trimMarks(0), { high: 240000, low: 120000 });
  assert.equal(trimMarks(32000).high, 240000, 'a small window does not trim earlier than before');
});

test('a chat below half of a large window is not trimmed at all', () => {
  const messages = chat(20);   // about 1M characters
  assert.notEqual(trimMessages(messages), messages);
  assert.equal(trimMessages(messages, { window: 600000 }), messages);
});

test('the size of the system prompt and tools counts toward the boundary', () => {
  const messages = chat(20);
  const request = { model: 'm', messages };
  assert.equal(trimRequest(request, { window: 600000 }), request);
  assert.notEqual(trimRequest({ ...request, system: 'x'.repeat(400000) }, { window: 600000 }).messages, messages);
  assert.equal(trimRequest(request, { size: 1000 }), request, 'a short body is not measured');
});

test('a screenshot counts as a picture, not as its base64 text', () => {
  const shot = 'A'.repeat(300000);
  const withShots = (steps) => [{ role: 'user', content: [{ type: 'text', text: 'Check the page' }] }, ...Array.from({ length: steps }, (_, i) => [
    { role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { file_path: `/p/s${i}.png` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: shot } }] }] },
  ]).flat()];
  // 12 screenshots: 3.6M characters of base64, about 77k as the model counts them.
  const messages = withShots(12);
  assert.equal(trimMessages(messages), messages);
});

test('a server AI\'s chat is measured as it is sent', () => {
  const entries = chat(20).map((message) => ({ type: message.role, message }));
  assert.ok(historyTokens(entries, { trimmed: true }) < historyTokens(entries) * 0.7);
});

test('a chat that stays past LOW after a move is not trimmed again every few steps (each move re-reads the prompt)', () => {
  // Steps whose trimmed form stays large (long commands): after the first move the request is still past LOW.
  const longStep = (i) => [
    { role: 'assistant', content: [{ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command: `node probe-${i}.js `.padEnd(9000, 'x') } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `b${i}`, content: 'y'.repeat(4000) }] },
  ];
  const all = [{ role: 'user', content: 'Build the game' }, ...Array.from({ length: 90 }, (_, i) => longStep(i)).flat()];
  const cuts = new Set();
  for (let n = 3; n <= all.length; n += 2) {
    const sub = all.slice(0, n);
    const out = trimMessages(sub, { window: 200000 });
    cuts.add(out.findLastIndex((message, i) => message !== sub[i]) + 1);
  }
  // 90 steps of ~13k characters (~1.2M in all) against HIGH 400k: a move every 8 steps would be 6 and more.
  assert.ok(cuts.size - 1 <= 4, `boundary moved ${cuts.size - 1} times`);
  assert.ok(cuts.size - 1 >= 1);
});

test('only the latest step keeps its reasoning; a step changes only once, when the next one comes', async () => {
  const { withoutOldThinking } = await import('../src/trim-history.js');
  const step = (i, extra = []) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: `plan ${i}`, signature: '' }, ...extra, { type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: `step ${i}` } }] });
  const result = (i) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `out ${i}` }] });
  const chat = (n) => [{ role: 'user', content: 'Build it' }, ...Array.from({ length: n }, (_, i) => [step(i), result(i)]).flat()];
  const a = withoutOldThinking(chat(3));
  assert.deepEqual(a[1].content.map((b) => b.type), ['tool_use']);
  assert.deepEqual(a[5].content.map((b) => b.type), ['thinking', 'tool_use'], 'the latest step keeps its reasoning');
  // Cache: the next request repeats the previous one's messages up to the step before the latest.
  const b = withoutOldThinking(chat(4));
  assert.equal(JSON.stringify(b.slice(0, 5)), JSON.stringify(a.slice(0, 5)));
  assert.deepEqual(b[7].content.map((x) => x.type), ['thinking', 'tool_use']);
  // A step of reasoning alone keeps its place; nothing to drop returns the same array.
  const only = [{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'x' }] }, { role: 'user', content: 'go on' }, { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }];
  assert.deepEqual(withoutOldThinking(only)[1].content, [{ type: 'text', text: '(reasoning left out)' }]);
  const plain = [{ role: 'user', content: 'q' }, { role: 'assistant', content: [{ type: 'text', text: 'a' }] }];
  assert.equal(withoutOldThinking(plain), plain);
});
