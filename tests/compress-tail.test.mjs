import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanMessage, splitTail } from '../src/compress.js';

let n = 0;
const entry = (type, content) => ({ type, uuid: `u${++n}`, message: { role: type, content } });
const prompt = (text) => entry('user', [{ type: 'text', text }]);
const call = (id, command) => entry('assistant', [{ type: 'tool_use', id, name: 'Bash', input: { command } }]);
const result = (id, text) => entry('user', [{ type: 'tool_result', tool_use_id: id, content: text }]);

// One task of many steps, as a Multi AI member gets it: a single prompt, then calls and results.
function longTask(steps) {
  const chain = [prompt('Fix the beam leak')];
  for (let i = 0; i < steps; i++) chain.push(call(`t${i}`, `node tools/simtest.js ${i}`), result(`t${i}`, 'x'.repeat(3000)));
  return chain;
}

test('a task longer than the tail keeps its newest steps, starting at a step after a tool result', () => {
  const chain = longTask(200);
  const { head, tail } = splitTail(chain, 20000);
  assert.ok(tail.length > 10 && tail.length < chain.length);
  assert.equal(tail[0].type, 'assistant');
  assert.equal(head.at(-1).message.content[0].type, 'tool_result');
  assert.deepEqual([...head, ...tail], chain);
});

test('a prompt within the tail is still where it starts', () => {
  const chain = [...longTask(200), prompt('Now the camp lights'), call('a', 'ls'), result('a', 'ok')];
  const { tail } = splitTail(chain, 20000);
  assert.equal(tail[0].message.content[0].text, 'Now the camp lights');
});

test('the summarizer reads text whole but tool calls and output shortened', () => {
  const words = 'w'.repeat(9000);
  const write = entry('assistant', [{ type: 'text', text: words }, { type: 'tool_use', id: 'w', name: 'Write', input: { file_path: '/p/a.js', content: 'c'.repeat(20000) } }]);
  const output = result('w', 'o'.repeat(20000));
  const short = cleanMessage(write, { preserve: true, fullTools: false });
  assert.ok(short.includes(words) && short.includes('/p/a.js') && short.length < 12000);
  assert.ok(cleanMessage(output, { preserve: true, fullTools: false }).length < 2000);
  assert.ok(cleanMessage(write, { preserve: true }).length > 29000);
});
