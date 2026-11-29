import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { MultiTasks, summarizeToolResult } from '../src/multi-tasks.js';
const context = {};
vm.runInNewContext(fs.readFileSync(new URL('../src/renderer/multi-progress.js', import.meta.url), 'utf8'), context);
const { current } = context.MultiProgress;

test('progress keeps active work visible when a sibling completes and shows actual exit', () => {
  const tasks = {
    a:{provider:'coder',stage:'visuals',phase:'tool',updatedAt:1,elapsedMs:7000,waitingFor:'tool',lastCommand:'npm test',
      lastCommandResult:{exitCode:1,summary:'one failure'}},
    b:{provider:'planner',phase:'completed',updatedAt:2},
  };
  const view = current(tasks, {coder:'Coder'});
  assert.match(view.text, /Coder · visuals/);
  assert.match(view.text, /exit 1/);
  assert.match(view.detail, /one failure/);
  assert.equal(view.active, true);
  tasks.a.phase = 'completed'; tasks.a.updatedAt = 3;
  assert.equal(current(tasks).active, false);
});
test('routine status check and measured checkpoint remain visible without a cutoff', () => {
  const view = current({ a: { provider: 'coder', phase: 'tool', elapsedMs: 100000,
    activeMs: 80000,
    lastStatusCheck: { activeMs: 70000 },
    lastCheckpoint: { outcome: 'failed', criterion: 'route', evidence: 'stuck at 15m' } } });
  assert.match(view.text, /status checked at 70s/);
  assert.doesNotMatch(view.text, /review required/);
  assert.match(view.detail, /continue if healthy/);
  assert.match(view.detail, /stuck at 15m/);
  assert.equal(view.active, true);
});

test('server retries show the actual HTTP error rather than healthy generation', () => {
  const view = current({ a: { provider: 'coder', phase: 'running', waitingFor: 'server retry', serverRetrying: true,
    lastUsefulActivityAt: 1000, elapsedMs: 12000,
    lastServerError: { status: 503, attempt: 2, maxRetries: 9, message: 'engine stopped unexpectedly' } } });
  assert.match(view.text, /HTTP 503/);
  assert.match(view.text, /retry 2\/9/);
  assert.match(view.detail, /engine stopped unexpectedly/);
  assert.match(view.detail, /1970-01-01T00:00:01\.000Z/);
  assert.equal(view.active, true);
});
test('recovered server errors remain visible as history without claiming another retry', () => {
  const view = current({ a: { provider: 'coder', phase: 'completed', serverRetrying: false,
    lastServerError: { status: 500, attempt: 1, message: 'temporary server failure' } } });
  assert.doesNotMatch(view.text, /retry/);
  assert.match(view.detail, /temporary server failure/);
  assert.equal(view.active, false);
});
test('tool summaries bound text and never infer pass from successful execution', () => {
  const result = summarizeToolResult({tool_use_id:'t',content:[{type:'text',text:'FAIL 1 test\nExit: 0'},{type:'image',data:'secret'}]}, 'Bash');
  assert.equal(result.exitCode, 0);
  assert.equal(result.isError, false);
  assert.match(result.summary, /FAIL/);
  assert.doesNotMatch(result.summary, /secret/);
  assert.equal(summarizeToolResult({content:'test says 20 tests passed'}, 'Bash').exitCode, undefined);
  assert.equal(summarizeToolResult({content:'x'.repeat(3000)},'Read').summary.length,700);
});
test('task status retains command evidence after completion and cleanup', async () => {
  const tasks = new MultiTasks({pollMs:0});
  await tasks.run('coder',[],async job => {
    tasks.activity(job,{lastCommand:'node test',lastCommandResult:{exitCode:2,summary:'failed'}});
    return 'reported failure';
  }, {stage:'core'});
  assert.equal(tasks.status()[0].lastCommandResult.exitCode,2);
  assert.equal(tasks.status()[0].stage,'core');
  assert.equal(tasks.timer,null);
});
