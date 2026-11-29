import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexTools } from '../src/codex-tools.js';
import { recallExactDetails } from '../src/history-details.js';
import { historyDetailsServer, recallHistory } from '../src/history-recall.js';

const user = (content) => ({ type: 'user', message: { content } });
const assistant = (content) => ({ type: 'assistant', message: { content } });
const history = [
  user('Configure the Atlas model and endpoint for Atlas embedding.'),
  user('Atlas model and endpoint: vendor/atlas-embed-v2 https://atlas.example/v1/embeddings'),
  user('Atlas model endpoint moved to https://atlas.example/v2/embeddings'),
  user('Investigate Atlas daemon startup port and error code.'),
  assistant([{ type: 'tool_use', input: { command: 'atlas-daemon --port 8765' } }]),
  user([{ type: 'tool_result', content: `${'startup progress\n'.repeat(300)}Atlas daemon ERROR: EADDRINUSE` }]),
  user('Atlas endpoint Authorization: Bearer secret-credential https://atlas.example/do-not-show'),
  user('Atlas endpoint https://atlas.example/hidden?access_token=private'),
  user('Atlas endpoint https://user:password@atlas.example/private'),
];

test('exact details preserve endpoint revisions and find older command and log values', () => {
  const url = recallExactDetails(history, ['What was the Atlas embedding endpoint URL and model id?']);
  assert.match(url, /vendor\/atlas-embed-v2/);
  assert.match(url, /https:\/\/atlas\.example\/v1\/embeddings[\s\S]*https:\/\/atlas\.example\/v2\/embeddings/);
  assert.doesNotMatch(url, /secret-credential|do-not-show|hidden|password/);

  const result = recallHistory(history, '1. What was the Atlas daemon port parameter?\n2. What was the Atlas daemon error code?');
  assert.match(result, /\[command, history #5\] --port 8765/);
  assert.match(result, /\[tool output, history #6\] EADDRINUSE/);
  assert.ok(Buffer.byteLength(result, 'utf8') <= 6000);
  assert.equal(recallExactDetails(history, ['Write a poem about flowers']), '');
});

test('the Codex MCP bridge can look up an exact value and respects disabling', async () => {
  const bridge = new CodexTools({ tools: [] });
  let enabled = true;
  try {
    const server = historyDetailsServer(() => history, () => enabled);
    assert.deepEqual(await bridge.setServers({ history_details: server }), { errors: {} });
    const input = { query: 'Atlas daemon error code' };
    const tool = 'mcp__history_details__find';
    assert.match((await bridge.call(tool, input)).content[0].text, /EADDRINUSE/);
    enabled = false;
    assert.equal((await bridge.call(tool, input)).isError, true);
  } finally {
    await bridge.close();
  }
});

test('mixed-case model IDs and filename quantization outscore unrelated values', () => {
  const chain = [
    user('Which model was tested for the Orion endpoint?'),
    user([{ type: 'tool_result', content: 'Artifact Orion-7B-UD-Q4_K_XL.gguf on 127.0.0.1' }]),
    assistant('The test used Vendor/Orion-7B-Instruct-GGUF.'),
    assistant('An unrelated Falcon model uses Q4_K_M. Orion shorthand: Q4_K_XL.'),
  ];
  const result = recallExactDetails(chain, ['What exact Orion model id and quantization were tested?']);
  assert.match(result, /Vendor\/Orion-7B-Instruct-GGUF/);
  assert.match(result, /UD-Q4_K_XL/);
  assert.doesNotMatch(result, /\] Q4_K_XL|127\.0\.0/);
  assert.doesNotMatch(recallExactDetails(chain, ['What Orion version was used?']), /127\.0\.0/);
});

test('exact lookup supports IP addresses, quoted job IDs, and CSS rules', () => {
  const chain = [
    assistant('The engine on 192.0.2.40 did not respond to /slots. Invalid example: 192.0.299.40.'),
    assistant('The background task with the failed badge was `job1a2b3`.'),
    assistant('Hide the spinner using `.pending.failed .spinner { display: none; }`.'),
    assistant('The sentinel `hidden42code` was unrelated.'),
  ];
  const ip = recallExactDetails(chain, ['What IP address did the engine use for /slots?']);
  assert.match(ip, /192\.0\.2\.40/);
  assert.doesNotMatch(ip, /192\.0\.299\.40/);
  const task = recallExactDetails(chain, ['What was the exact failed background task id?']);
  assert.match(task, /job1a2b3/);
  assert.doesNotMatch(task, /hidden42code/);
  assert.match(recallExactDetails(chain, ['What CSS selector hides the spinner?']), /\.pending\.failed \.spinner/);
});

test('automatic and on-demand search recover cross-language facts from historical answers', async () => {
  const chain = [
    assistant('Final perf re-measurement: worst case with memoKey on 30 chars was 108 ms.'),
    assistant('Поточна збірка містить тільки .app, без zip-архіву.'),
  ];
  const questions = [
    ['Скільки мілісекунд зайняв найгірший замір із memoKey на 30 символах?', /108 ms/],
    ['Wie lange dauerte der Test mit memoKey und 30 Zeichen?', /108 ms/],
    ['memoKey を使った 30 文字の測定結果は？', /108 ms/],
    ['Який формат створила остання збірка? Чи створився ZIP?', /тільки \.app, без zip/],
  ];
  const bridge = new CodexTools({ tools: [] });
  try {
    await bridge.setServers({ history_details: historyDetailsServer(() => chain, () => true) });
    for (const [query, expected] of questions) {
      assert.match(recallHistory(chain, query), expected);
      const result = await bridge.call('mcp__history_details__find', { query });
      assert.match(result.content[0].text, expected);
    }
  } finally {
    await bridge.close();
  }
});
