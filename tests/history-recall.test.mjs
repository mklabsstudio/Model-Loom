import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recallHistory } from '../src/history-recall.js';
import { AgentSession } from '../src/sessions.js';

const prompt = 'Як застосунок запобігає дублюванню Markdown-картинок?';
const oldRule = 'Щоб запобігти дублюванню, застосунок додає кожне відсутнє Markdown-зображення.';
const newRule = 'Пізніше виправлення: щоб запобігти дублюванню, якщо відповідь уже показує одну Markdown-картинку, застосунок не додає інших.';
const entry = (type, content) => ({ type, message: { role: type, content } });

test('related revisions reach the model in chronological order before the current request', () => {
  const chain = [
    entry('user', prompt),
    entry('assistant', oldRule),
    entry('user', [{ type: 'tool_result', content: 'Authorization: Bearer private-credential about дублюванню Markdown-картинок' }]),
    entry('user', prompt),
    entry('assistant', newRule),
  ];
  const excerpt = recallHistory(chain, prompt);
  assert.equal(excerpt, `${oldRule}\n\n${newRule}`);
  assert.equal(recallHistory(chain, 'Explain Saturn satellite orbits'), '');

  let sent;
  const session = {
    repeats: { reset() {} }, growthGuard: { reset() {} },
    queue: { push(item) { sent = item.message.content; } },
  };
  AgentSession.prototype.sendPrepared.call(session, prompt, [], excerpt);
  assert.equal(session.request, prompt);
  assert.ok(sent.includes('use the newest applicable decision'));
  assert.ok(sent.endsWith(`${excerpt}\n\nCurrent user request:\n${prompt}`));
});

test('numbered and bulleted topics each find a relevant excerpt without duplication', () => {
  const endpoint = 'Nemotron streaming uses the /v1/chat/completions endpoint.';
  const branch = 'Fork branch retains the history before the selected message.';
  const chain = [entry('assistant', endpoint), entry('assistant', newRule), entry('assistant', branch)];
  const topics = ['How does Fork branch retain history?', prompt, 'Which endpoint does Nemotron streaming use?', prompt];
  for (const prefix of [(i) => `${i + 1}.`, () => '-']) {
    const request = topics.map((topic, i) => `${prefix(i)} ${topic}`).join('\n');
    assert.equal(recallHistory(chain, request), [endpoint, newRule, branch].join('\n\n'));
  }
});

test('multilingual excerpts share one UTF-8 budget', () => {
  const names = Array.from({ length: 12 }, (_, i) => `інструмент_${i}`);
  const chain = names.map((name) => entry('assistant', `${name} перевірка ${'історія '.repeat(140)}`));
  const request = names.map((name, i) => `${i + 1}) ${name} перевірка`).join('\n');
  const excerpts = recallHistory(chain, request);
  assert.ok(excerpts.includes(names[0]));
  assert.ok(excerpts.includes(names[1]));
  assert.ok(Buffer.byteLength(excerpts, 'utf8') <= 6000);
});

test('automatic recall finds arbitrary facts in old tool output and user messages', () => {
  const oldLog = {
    type: 'tool_result',
    content: `${'worker still running\n'.repeat(200)}Renderer migration verdict: the drawing reopened in draft mode after the fallback.\nAuthorization: Bearer secret-value for renderer migration`,
  };
  const chain = [
    entry('user', 'Inspect the renderer migration and fallback.'),
    entry('user', [oldLog]),
    entry('user', 'The release audience is volunteer museum guides.'),
    entry('assistant', 'I have noted the release plan.'),
  ];
  const request = 'What was the renderer migration verdict after fallback?\nWho was the release audience?';
  const found = recallHistory(chain, request);
  assert.match(found, /drawing reopened in draft mode/);
  assert.match(found, /volunteer museum guides/);
  assert.doesNotMatch(found, /secret-value|worker still running/);
  assert.ok(Buffer.byteLength(found, 'utf8') <= 6000);
});

test('long paths are not taken for secrets, and a measured value needs only one shared word', async () => {
  const { looksSecret } = await import('../src/history-evidence.js');
  assert.equal(looksSecret('/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude'), false);
  assert.equal(looksSecret('01a22273-7d77-7830-9f2a-3a3c748e07a1'), false);
  assert.equal(looksSecret('key sk9Hq2LmPz8XvB4nRt6YwK1cJd3FgA7eUo5'), true);
  const listing = { type: 'tool_result', content: [
    'boot log line one', '41 12.5MB /opt/app/node_modules/@vendor/worker-darwin-arm64/bin/worker --serve',
    '42 98.2MB /opt/app/Contents/MacOS/Main',
  ].join('\n') };
  const chain = [entry('user', 'Measure the memory of every process'), entry('user', [listing]), entry('assistant', 'Done.')];
  const found = recallHistory(chain, 'How much memory did the worker process use?');
  assert.match(found, /12\.5MB/);
  assert.doesNotMatch(found, /boot log/);
});

test('a repeated measurement brings its earliest output, grouped under the command that made it', () => {
  const call = (id, command) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const result = (id, text) => entry('user', [{ type: 'tool_result', tool_use_id: id, content: text }]);
  const chain = [
    entry('user', 'Measure the memory of the app and its worker'),
    call('a', 'cat notes.md; ps aux | awk "{print $2, $6/1024 \\"MB\\", $11}"'),
    result('a', 'notes about the app\nmore notes\n41 12.5MB /opt/app/worker-bin/worker --serve\n42 98.2MB /opt/app/Main'),
    call('b', 'node bench.mjs'), result('b', 'worker list: 290ms, rss peak 243MB (+164MB)'),
    call('c', 'node bench.mjs --again'), result('c', 'worker list: 21ms, rss peak 183MB (+0MB)'),
  ];
  const found = recallHistory(chain, 'How much rss did the worker use in the first measurement?');
  assert.match(found, /12\.5MB/);
  assert.match(found, /\[tool output, history #3 · ps aux/);
  assert.match(found, /rss peak 183MB/);
  assert.ok(found.indexOf('12.5MB') < found.indexOf('183MB'), 'oldest first');
});
