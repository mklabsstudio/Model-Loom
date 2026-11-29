import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { MultiTasks } from '../src/multi-tasks.js';
const context = {};
vm.runInNewContext(fs.readFileSync(new URL('../src/renderer/multi-progress.js', import.meta.url), 'utf8'), context);
const { current } = context.MultiProgress;
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  let now = 0, job, finish;
  const events = [];
  const gate = new Promise(resolve => { finish = resolve; });
  const queue = new MultiTasks({ now: () => now, pollMs: 0, emit: e => events.push(e) });
  const run = queue.run('local', ['code'], j => { job = j; queue.activity(j, { phase: 'running', waitingFor: 'model response' }); return gate; });
  return { queue, run, events, finish, get job() { return job; }, at(t) { now = t; } };
}
const start = { type: 'message_start', message: {} };
const toolStart = { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Bash' } };
const json = text => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: text } });

test('a long streamed reply is activity: no status check and no inactivity while tokens arrive', async () => {
  const f = fixture(); await tick();
  const messages = [];
  f.queue.attachUpdates(f.job, m => messages.push(m));
  f.at(1000); f.queue.stream(f.job, start, 32000);
  f.queue.stream(f.job, toolStart, 32000);
  f.queue.stream(f.job, json('{"command":"cat > src/render.js << \'EOF\'\\n// renderer'));
  // 11 minutes of tokens, one event every 10 s.
  for (let t = 2000; t <= 700000; t += 10000) {
    f.at(t); f.queue.stream(f.job, json('x'.repeat(100)));
    f.queue.checkInactivity();
  }
  assert.equal(messages.length, 0, 'a model that is writing must not be interrupted by a status check');
  const view = f.queue.status(f.job.id);
  assert.equal(view.inactivity, false);
  assert.equal(view.stream.tool, 'Bash');
  assert.equal(view.stream.target, "cat > src/render.js << 'EOF'");
  assert.equal(view.stream.readingPrompt, false);
  assert.ok(view.stream.tokens > 2000 && view.stream.estimated);
  assert.ok(view.lastUsefulActivityAt < 2000, 'streaming is not counted as a useful step');
  const label = current({ a: view }, { local: 'InkLing' }).text;
  assert.match(label, /writing Bash \(cat > src\/render\.js << 'EOF'\) · ~\d+(\.\d)?k?\/32\.0k tok · \d+ tok\/s · last token 0s ago/);
  assert.doesNotMatch(label, /no reported activity|waiting for model response/);
  f.finish('ok'); await f.run;
});

test('tokens are calibrated on the server count, and the limit warning fires once at 85%', async () => {
  const f = fixture(); await tick();
  f.queue.stream(f.job, start, 1000);
  f.queue.stream(f.job, { type: 'content_block_start', index: 0, content_block: { type: 'text' } });
  f.queue.stream(f.job, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'y'.repeat(1200) } });
  f.queue.stream(f.job, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 500 } });
  f.queue.stream(f.job, { type: 'message_stop' });
  assert.equal(f.job.charsPerToken, 2.4);
  assert.equal(f.queue.status(f.job.id).stream, null, 'a finished reply is not shown as streaming');
  f.events.length = 0;
  f.at(5000); f.queue.stream(f.job, start, 1000);
  f.queue.stream(f.job, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'y'.repeat(2050) } });
  f.at(5001); f.queue.stream(f.job, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'y'.repeat(10) } });
  const warnings = f.events.filter(e => /near the output limit/.test(e.text));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /~854 of 1000 tokens/);
  assert.match(current({ a: f.queue.status(f.job.id) }).text, /near the output limit/);
  f.finish('ok'); await f.run;
});

test('a reply cut at the output limit tells the member to write in parts and shows it to the lead', async () => {
  const f = fixture(); await tick();
  const messages = [];
  f.queue.attachUpdates(f.job, m => messages.push(m));
  f.queue.stream(f.job, start, 32000);
  f.queue.stream(f.job, { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Write' } });
  f.queue.stream(f.job, json('{"file_path":"/p/src/render.js","content":"' + 'z'.repeat(300)));
  f.queue.stream(f.job, { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 32000 } });
  f.queue.stream(f.job, { type: 'message_stop' });
  assert.equal(messages.length, 1);
  assert.match(messages[0], /output limit \(32000 of 32000 tokens\) while writing Write \(render\.js\)/);
  assert.match(messages[0], /600 lines/);
  const view = f.queue.status(f.job.id);
  assert.deepEqual({ ...view.lastTruncation, at: 0 }, { at: 0, tokens: 32000, maxOutput: 32000, tool: 'Write', target: 'render.js', inRow: 1 });
  assert.match(current({ a: view }).detail, /Reply cut at the output limit/);
  f.finish('ok'); await f.run;
});

test('an open stream that stops sending tokens is reported as stalled; prompt reading is not', async () => {
  const f = fixture(); await tick();
  f.at(1000); f.queue.stream(f.job, start, 32000);
  f.at(200000); f.queue.checkInactivity();
  let view = f.queue.status(f.job.id);
  assert.equal(view.inactivity, false, 'reading a long prompt sends no tokens by design');
  assert.match(current({ a: view }).text, /model reading the prompt 199s/);
  f.queue.stream(f.job, { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } });
  f.queue.stream(f.job, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } });
  f.at(319999); f.queue.checkInactivity();
  assert.equal(f.queue.status(f.job.id).inactivity, false);
  f.at(320000); f.queue.checkInactivity();
  view = f.queue.status(f.job.id);
  assert.equal(view.inactivity, true);
  assert.match(f.events.at(-1).text, /no tokens for 120s/);
  assert.match(current({ a: view }).text, /reply stalled · thinking/);
  assert.equal(f.job.controller.signal.aborted, false, 'a stall is reported, never cancelled automatically');
  f.at(321000); f.queue.stream(f.job, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'ok' } });
  assert.equal(f.queue.status(f.job.id).inactivity, false);
  f.finish('ok'); await f.run;
});

test('stream events after the task finished or was cancelled change nothing', async () => {
  const f = fixture(); await tick();
  f.finish('done'); await f.run;
  f.queue.stream(f.job, start, 32000);
  assert.equal(f.job.stream, undefined);
});

test('cuts in a row are counted, said plainly to the member and shown to the lead as a loop risk; a full reply resets them', async () => {
  const f = fixture(); await tick();
  const messages = [];
  f.queue.attachUpdates(f.job, m => messages.push(m));
  const cut = (block) => {
    f.queue.stream(f.job, start, 32000);
    f.queue.stream(f.job, { type: 'content_block_start', index: 0, content_block: { type: block } });
    f.queue.stream(f.job, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'w'.repeat(500) } });
    f.queue.stream(f.job, { type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 32000 } });
    f.queue.stream(f.job, { type: 'message_stop' });
  };
  cut('thinking');
  assert.match(messages[0], /while writing its reasoning/);
  assert.doesNotMatch(messages[0], /in a row/);
  cut('thinking');
  assert.match(messages[1], /2 cut replies in a row: do not repeat the same approach/);
  assert.match(f.events.at(-1).text, /2 times in a row .*loop risk/);
  assert.match(current({ a: f.queue.status(f.job.id) }).detail, /2 cuts in a row: loop risk/);
  assert.equal(f.job.controller.signal.aborted, false, 'never cancelled automatically');
  f.queue.stream(f.job, start, 32000);
  f.queue.stream(f.job, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 300 } });
  f.queue.stream(f.job, { type: 'message_stop' });
  cut('thinking');
  assert.doesNotMatch(messages[2], /in a row/, 'a full reply in between starts the count again');
  f.finish('ok'); await f.run;
});
