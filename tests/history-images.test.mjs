import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexTools } from '../src/codex-tools.js';
import { deferredSession } from '../src/deferred-session.js';
import { historyImageServer, indexHistoryImages } from '../src/history-images.js';
import { trimSavedMessage } from '../src/trim-history.js';

const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } };
const chain = [
  { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Inspect the scrollbar' } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call1', name: 'screenshot' }] } },
  { type: 'user', uuid: 'u2', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'call1', content: [{ type: 'text', text: 'Captured' }, image] },
  ] } },
  { type: 'user', uuid: 'u3', message: { role: 'user', content: [image] } },
];

test('a trimmed screenshot can be listed without sending image bytes and opened by ID through MCP', async () => {
  const slim = chain.map((entry) => ({ ...entry, message: trimSavedMessage(entry.message, { old: true }) }));
  assert.deepEqual(indexHistoryImages(slim).map(({ id }) => id), ['u3:0']);

  let enabled = true;
  let reads = 0;
  const bridge = new CodexTools({ tools: [] });
  try {
    const server = historyImageServer(() => { reads++; return chain; }, () => enabled);
    assert.deepEqual(await bridge.setServers({ history: server }), { errors: {} });
    const call = (input) => bridge.call('mcp__history__open_image', input);
    const list = await call({ query: 'scrollbar screenshot' });
    assert.equal(list.content.length, 1);
    assert.equal(list.content[0].type, 'text');
    assert.match(list.content[0].text, /call1:1/);
    assert.doesNotMatch(list.content[0].text, /YQ==|u3:0/);

    const open = await call({ image_id: 'call1:1' });
    assert.deepEqual(open.content, [{ type: 'image', mimeType: 'image/png', data: 'YQ==' }]);
    assert.equal((await call({ image_id: 'another-chat:0' })).isError, true);

    enabled = false;
    assert.equal((await call({ image_id: 'call1:1' })).isError, true);
    assert.equal(reads, 3);
  } finally {
    await bridge.close();
  }
});

test('a deferred chat retains the model-switch signal until context preparation', () => {
  assert.equal(deferredSession({ resume: 'chat-id', modelSwitch: true }).modelSwitch, true);
});
