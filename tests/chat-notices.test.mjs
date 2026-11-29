import test from 'node:test';
import assert from 'node:assert/strict';
import { withNotices } from '../src/chat-notices.js';

const prompt = (uuid) => ({ type: 'user', uuid, message: { content: 'hi' } });
const answer = (uuid) => ({ type: 'assistant', uuid, message: { content: [{ type: 'text', text: 'ok' }] } });
const result = (uuid) => ({ type: 'user', uuid, message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } });

test('a saved line goes after its message; a `next` line after the following user message; an unknown one at the end', () => {
  const messages = [prompt('u1'), answer('a1'), result('r1'), answer('a2'), prompt('u2'), answer('a3')];
  const out = withNotices([
    { after: 'r1', kind: 'task', note: { status: 'completed' } },
    { after: 'a2', next: true, kind: 'result', text: 'Stopped: x' },
    { after: 'gone', kind: 'line', text: 'Limit' },
  ], messages);
  assert.deepEqual(out.map((m) => m.uuid || m.notice.kind), ['u1', 'a1', 'r1', 'task', 'a2', 'u2', 'result', 'a3', 'line']);
  assert.deepEqual(out[3], { type: 'notice', notice: { kind: 'task', note: { status: 'completed' } } });
  assert.equal(withNotices(undefined, messages), messages);
});
