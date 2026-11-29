import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { compactRequest, forgetCompactions } from '../src/relay-compact.js';
import { openaiBaseUrl } from '../src/openai.js';

const tools = ['Read', 'Write', 'Edit', 'Bash', 'Grep'].map((name) => ({ name, description: name, input_schema: { type: 'object', properties: {} } }));

// A task in one turn: the prompt, then `steps` tool calls with their results of `chars` characters each.
function chat(steps, { chars = 1000, prompt = 'Fix the build please' } = {}) {
  const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
  for (let i = 0; i < steps; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${i}`, name: 'Bash', input: { command: `step ${i}` } }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${i}`, content: `output ${i} `.padEnd(chars, 'x') }] });
  }
  return { model: 'm', max_tokens: 1000, tools, messages };
}
const tokens = (request) => JSON.stringify(request).length / 4;

// Every tool_result answers a tool_use of the message just before it.
function assertPaired(messages) {
  assert.equal(messages[0].role, 'user');
  for (let i = 1; i < messages.length; i++) {
    assert.notEqual(messages[i].role, messages[i - 1].role, `roles alternate at ${i}`);
    for (const block of Array.isArray(messages[i].content) ? messages[i].content : []) {
      if (block.type !== 'tool_result') continue;
      const ids = (messages[i - 1].content || []).filter((b) => b.type === 'tool_use').map((b) => b.id);
      assert.ok(ids.includes(block.tool_use_id), `tool_result ${block.tool_use_id} follows its call`);
    }
  }
}

test('a short chat goes as it is and asks for nothing', async () => {
  forgetCompactions();
  let asked = 0;
  const request = chat(4);
  const sent = await compactRequest(request, { window: 100000, ask: async () => { asked++; return 'S'; } });
  assert.equal(sent, request);
  assert.equal(asked, 0);
});

test('the summary is written ahead, applied at the point, and kept for the rest of the turn', async () => {
  forgetCompactions();
  const asks = [];
  const ask = async ({ prompt }) => { asks.push(prompt); return 'SUMMARY of the early steps'; };
  const window = 40000;
  // ~70% of the window: past the start (65%), below the point (80%).
  let steps = 2;
  while (tokens(chat(steps)) < window * 0.7) steps++;
  const early = chat(steps);
  const sentEarly = await compactRequest(early, { window, share: 0.8, ask });
  assert.equal(sentEarly, early, 'below the point the request is not changed');
  await new Promise((resolve) => setTimeout(resolve, 20));   // the background summary
  assert.ok(asks.length >= 1, 'the summary started in the background');
  assert.match(asks[0], /step 0/);

  // The task goes on past the point: the older steps go as the summary, the newest stay verbatim.
  let more = steps;
  while (tokens(chat(more)) < window * 0.85) more++;
  const late = chat(more);
  const before = asks.length;
  const sent = await compactRequest(late, { window, share: 0.8, ask });
  assert.equal(asks.length, before, 'a ready summary is used without waiting');
  assert.ok(tokens(sent) < window * 0.8, `compacted under the point: ${Math.round(tokens(sent))}`);
  assert.match(JSON.stringify(sent.messages[0]), /SUMMARY of the early steps/);
  assert.deepEqual(sent.messages.at(-1), late.messages.at(-1));
  assertPaired(sent.messages);

  // The next request of the turn (one step more) gets the same summary for the same messages.
  const next = chat(more + 1);
  const sentNext = await compactRequest(next, { window, share: 0.8, ask });
  assert.equal(JSON.stringify(sentNext.messages.slice(0, sent.messages.length)), JSON.stringify(sent.messages));
  assert.equal(sentNext.messages.length, sent.messages.length + 2);
});

test('a chat that reaches the point with no summary waits for one', async () => {
  forgetCompactions();
  let asked = 0;
  const ask = async () => { asked++; await new Promise((resolve) => setTimeout(resolve, 30)); return 'LATE SUMMARY'; };
  const window = 30000;
  let steps = 2;
  while (tokens(chat(steps)) < window * 0.9) steps++;
  const sent = await compactRequest(chat(steps), { window, share: 0.8, ask });
  assert.ok(asked >= 1);
  assert.match(JSON.stringify(sent.messages[0]), /LATE SUMMARY/);
  assertPaired(sent.messages);
});

test('a failed summary leaves the request whole', async () => {
  forgetCompactions();
  const window = 30000;
  let steps = 2;
  while (tokens(chat(steps)) < window * 0.9) steps++;
  const request = chat(steps);
  const sent = await compactRequest(request, { window, share: 0.8, ask: async () => { throw new Error('bad request'); } });
  assert.equal(sent, request);
});

test('the OpenAI relay compacts a long turn with a summary it asks its own server for', async () => {
  forgetCompactions();
  const seen = [];
  const server = http.createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on('data', (c) => chunks.push(c));
    incoming.on('end', () => {
      // The relay asks for the model list (its reply cap) first.
      if (incoming.method !== 'POST') return outgoing.end(JSON.stringify({ data: [] }));
      const body = JSON.parse(Buffer.concat(chunks));
      const summary = JSON.stringify(body.messages).includes('You compress the history');
      seen.push({ summary, chars: JSON.stringify(body.messages).length, text: JSON.stringify(body.messages) });
      outgoing.writeHead(200, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ id: 'x', model: body.model, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: summary ? 'RELAY SUMMARY' : 'done' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const window = 30000;
    const base = await openaiBaseUrl({ id: 'test-compact', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'm', apiKey: 'k', contextWindow: window, compactShare: 0.8 });
    let steps = 2;
    while (tokens(chat(steps)) < window * 0.9) steps++;
    const response = await fetch(`${base}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify(chat(steps)) });
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.equal(json.content.find((b) => b.type === 'text')?.text, 'done');
    const summaries = seen.filter((s) => s.summary);
    const turn = seen.filter((s) => !s.summary);
    assert.ok(summaries.length >= 1, 'the relay asked its server for a summary');
    assert.equal(turn.length, 1);
    assert.match(turn[0].text, /RELAY SUMMARY/);
    assert.ok(turn[0].chars < JSON.stringify(chat(steps).messages).length * 0.8, 'the turn went compacted');
  } finally {
    server.close();
  }
});

test('on a small window the point stays under Claude Code\'s own limit (window − reply reserve − 3k)', async () => {
  forgetCompactions();
  let asked = 0;
  const ask = async () => { asked++; return 'SMALL SUMMARY'; };
  const window = 28000;   // the 28k case: Claude Code reserves 7000 for the reply and refuses past 18000
  let steps = 2;
  const at = (n) => ({ ...chat(n, { chars: 400 }), max_tokens: 7000 });
  while (tokens(at(steps)) < 17500) steps++;
  assert.ok(tokens(at(steps)) < 18000, 'below Claude Code\'s limit, above 80% of it');
  const sent = await compactRequest(at(steps), { window, share: 0.8, ask });
  assert.ok(asked >= 1, 'compacted before Claude Code refuses');
  assert.match(JSON.stringify(sent.messages[0]), /SMALL SUMMARY/);
  assert.ok(tokens(sent) < 17000, `under the point: ${Math.round(tokens(sent))}`);
  assertPaired(sent.messages);
});

test('instructions and tools that leave no room are not compacted (the overflow path reports it)', async () => {
  forgetCompactions();
  let asked = 0;
  const big = { ...chat(20, { chars: 400 }), max_tokens: 7000, system: 'x'.repeat(15500 * 4) };
  const sent = await compactRequest(big, { window: 28000, share: 0.8, ask: async () => { asked++; return 'S'; } });
  assert.equal(sent, big);
  assert.equal(asked, 0);
});

test('a turn of large steps is compacted one step before Claude Code\'s limit (it never sends the crossing one)', async () => {
  forgetCompactions();
  let asked = 0;
  const ask = async () => { asked++; return 'STEP SUMMARY'; };
  const window = 64000;   // the 64k case: 20k reply reserve, Claude Code refuses past 41000; each read ~9.4k tokens
  const at = (n) => ({ ...chat(n, { chars: 37600 }), max_tokens: 32000, system: 'x'.repeat(15500 * 4) });
  let steps = 1;
  while (tokens(at(steps + 1)) < 41000) steps++;
  assert.ok(tokens(at(steps)) < 41000 && tokens(at(steps + 1)) >= 41000, 'the next step would cross the limit');
  const sent = await compactRequest(at(steps), { window, share: 0.8, ask });
  assert.ok(asked >= 1);
  assert.match(JSON.stringify(sent.messages[0]), /STEP SUMMARY/);
  assert.ok(tokens(sent) + 9400 < 41000, `the next step fits: ${Math.round(tokens(sent))} + 9400`);
  assertPaired(sent.messages);
});

test('screenshots count at what the model pays, not their base64 size: a short chat with pictures asks for no summary', async () => {
  forgetCompactions();
  const request = chat(30, { chars: 5000, prompt: 'Make the scene look better' });   // about 40k tokens of text
  // Two 500 KB screenshots the agent looked at: 1.3M base64 characters, about 3.2k tokens for the model.
  for (const i of [3, 7]) {
    request.messages[i * 2 + 2].content[0].content = [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(660000) } }];
  }
  let asked = 0;
  const sent = await compactRequest(request, { window: 200000, ask: async () => { asked++; return 'summary'; } });
  assert.equal(asked, 0);
  assert.equal(sent.messages, request.messages);
});

test('a chat the server counts higher than the estimate is compacted at the server\'s count', async () => {
  const { noteUsage } = await import('../src/relay-compact.js');
  const window = 100000;
  // ~60k by the estimate: under the summary start (65k at share 0.8), so nothing is asked.
  const request = chat(60, { chars: 3800 });
  forgetCompactions();
  let asked = 0;
  const ask = async () => { asked++; return 'summary'; };
  await compactRequest(request, { window, share: 0.8, ask });
  assert.equal(asked, 0);
  // The server reported 1.6x the estimate: the same chat is now past the point and goes as its summary.
  noteUsage(request, request, Math.round(tokens(request) * 1.6));
  const sent = await compactRequest(request, { window, share: 0.8, ask });
  assert.ok(asked >= 1);
  assert.ok(tokens(sent) < tokens(request));
  assertPaired(sent.messages);
});

test('on a one-request-at-a-time server no summary is written ahead; it is written at the point', async () => {
  forgetCompactions();
  const asks = [];
  const ask = async ({ prompt }) => { asks.push(prompt); return 'SUMMARY AT THE POINT'; };
  const window = 40000;
  let steps = 2;
  while (tokens(chat(steps)) < window * 0.7) steps++;
  const early = chat(steps);
  assert.equal(await compactRequest(early, { window, share: 0.8, ask, ahead: false }), early);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(asks.length, 0, 'nothing runs ahead to take the server and its prompt cache');
  let more = steps;
  while (tokens(chat(more)) < window * 0.85) more++;
  const sent = await compactRequest(chat(more), { window, share: 0.8, ask, ahead: false });
  assert.ok(asks.length >= 1);
  assert.match(JSON.stringify(sent.messages[0]), /SUMMARY AT THE POINT/);
  assertPaired(sent.messages);
});

test('the relay learns once how many requests the server runs at once, with the agent\'s key', async () => {
  const { slotsOf } = await import('../src/relay.js');
  let seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url, key: req.headers['x-api-key'] });
    res.end(JSON.stringify({ total_slots: 1 }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const upstream = { host: '127.0.0.1', port: server.address().port };
    assert.equal(slotsOf(upstream, { 'x-api-key': 'k', 'content-type': 'x' }), null, 'unknown until the server answers');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(slotsOf(upstream, {}), 1);
    assert.deepEqual(seen, [{ path: '/props', key: 'k' }], 'asked once');
    const silent = { host: '127.0.0.1', port: 1 };
    slotsOf(silent, {});
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(slotsOf(silent, {}), null, 'a server that does not say stays unknown (summary ahead as before)');
  } finally { server.close(); }
});

test('the room kept for the next step holds the model\'s reply: a 131k chat is compacted before its reply crosses Claude Code\'s limit', async () => {
  const { noteUsage } = await import('../src/relay-compact.js');
  // The Inkling 2 Mini case: a 131072 window, a 32000 reply cap, so Claude Code refuses past 108072. The request
  // went at 101.7k, the reply took 6.2k (thinking), and the next request crossed the limit without being sent.
  const window = 131072;
  const limit = window - 20000 - 3000;
  const at = (n) => ({ ...chat(n, { chars: 2000 }), max_tokens: 32000 });
  let steps = 2;
  while (tokens(at(steps)) < 101700) steps++;
  forgetCompactions();
  let asked = 0;
  const ask = async () => { asked++; return 'REPLY-AWARE SUMMARY'; };
  // An earlier request of the chat: the server counts it as estimated and its reply took 6.2k tokens.
  const earlier = at(steps - 1);
  await compactRequest(earlier, { window, share: 0.8, ask });
  noteUsage(earlier, earlier, Math.round(tokens(earlier)), { output: 6200 });
  const sent = await compactRequest(at(steps), { window, share: 0.8, ask });
  assert.ok(asked >= 1, 'compacted before the reply crosses the limit');
  assert.match(JSON.stringify(sent.messages[0]), /REPLY-AWARE SUMMARY/);
  assert.ok(tokens(sent) + 6200 + 500 < limit, `the reply and the next result fit: ${Math.round(tokens(sent))} + 6700 < ${limit}`);
  assertPaired(sent.messages);
});

test('with no reply measured yet a large window still keeps 12k of room under Claude Code\'s limit', async () => {
  const window = 131072;
  const limit = window - 20000 - 3000;
  const at = (n) => ({ ...chat(n, { chars: 2000 }), max_tokens: 32000 });
  let steps = 2;
  while (tokens(at(steps)) < limit - 11000) steps++;
  forgetCompactions();
  let asked = 0;
  const sent = await compactRequest(at(steps), { window, share: 0.8, ask: async () => { asked++; return 'FLOOR SUMMARY'; } });
  assert.ok(asked >= 1);
  assert.ok(tokens(sent) < limit - 12000, `under the floor: ${Math.round(tokens(sent))}`);
});
