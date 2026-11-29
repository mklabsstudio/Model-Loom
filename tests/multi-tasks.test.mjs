import test from 'node:test';
import assert from 'node:assert/strict';
import { MultiTasks, boundedTelemetry } from '../src/multi-tasks.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const tick = () => new Promise(resolve => setImmediate(resolve));
const make = options => new MultiTasks({ pollMs: 0, ...options });

test('same provider is FIFO while independent providers proceed', async () => {
  const queue = make(), gate = deferred(), started = [];
  const first = queue.run('local', [], async () => { started.push(1); await gate.promise; return 1; });
  const second = queue.run('local', [], async () => { started.push(2); return 2; });
  const other = queue.run('remote', [], async () => { started.push(3); return 3; });
  await tick();
  assert.deepEqual(started, [1, 3]);
  assert.equal(queue.status('task-2').phase, 'queued');
  gate.resolve();
  assert.deepEqual(await Promise.all([first, second, other]), [1, 2, 3]);
  assert.deepEqual(started, [1, 3, 2]);
});

test('writing-role locks survive failures and preserve conflicting FIFO', async () => {
  const queue = make(), gate = deferred(), started = [];
  const first = queue.run('a', ['code'], async () => { started.push('a'); await gate.promise; throw new Error('bad'); });
  const failure = assert.rejects(first, /bad/);
  const second = queue.run('b', ['code'], async () => { started.push('b'); });
  const third = queue.run('c', ['code'], async () => { started.push('c'); });
  await tick();
  assert.deepEqual(started, ['a']);
  gate.resolve();
  await Promise.all([failure, second, third]);
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.equal(queue.status('task-1').phase, 'failed');
});

test('cancelling queued work is immediate and never starts its worker', async () => {
  const queue = make(), gate = deferred();
  const first = queue.run('a', [], () => gate.promise);
  let started = false;
  const second = queue.run('a', [], () => { started = true; });
  const rejected = assert.rejects(second, /cancelled/);
  assert.equal(queue.cancel('task-2'), true);
  await rejected;
  assert.equal(queue.status('task-2').phase, 'cancelled');
  assert.equal(queue.cancel('missing'), false);
  gate.resolve(); await first;
  assert.equal(started, false);
});

test('cancelled active worker retains ownership until it actually exits', async () => {
  const queue = make(), gate = deferred();
  const first = queue.run('a', ['code'], () => gate.promise);
  const rejected = assert.rejects(first, /cancelled/);
  let secondStarted = false;
  const second = queue.run('b', ['code'], () => { secondStarted = true; });
  await tick(); queue.cancel('task-1'); await tick();
  assert.equal(queue.status('task-1').phase, 'cancelling');
  assert.equal(secondStarted, false);
  queue.activity(queue.jobs.get('task-1'), { phase: 'running', waitingFor: 'model' });
  assert.equal(queue.status('task-1').phase, 'cancelling', 'late SDK activity must not undo cancellation');
  gate.resolve();
  await Promise.all([rejected, second]);
  assert.equal(secondStarted, true);
});

test('abort cancels every queued job before releasing any ownership and permits a later run', async () => {
  const queue = make(), gate = deferred();
  const first = queue.run('a', [], () => gate.promise);
  const second = queue.run('a', [], () => assert.fail('queued worker started'));
  const third = queue.run('a', [], () => assert.fail('queued worker started'));
  const rejections = [first, second, third].map(p => assert.rejects(p, /cancelled/));
  await tick(); queue.abort(); gate.resolve();
  await Promise.all(rejections);
  assert.ok(queue.status().every(j => j.phase === 'cancelled'));
  assert.equal(await queue.run('a', [], () => 'new turn'), 'new turn');
});

test('status distinguishes silence, tool/permission waits, activity and terminal results', async () => {
  let now = 0, job;
  const events = [], gate = deferred();
  const queue = make({ now: () => now, idleMs: 50, emit: e => events.push(e) });
  const run = queue.run('a', [], j => { job = j; return gate.promise; }, { stage: 'integration', verification: 'finite HUD' });
  await tick();
  now = 49; queue.checkInactivity();
  assert.equal(queue.status(job.id).inactivity, false);
  now = 50; queue.checkInactivity();
  assert.equal(queue.status(job.id).inactivity, true);
  assert.equal(job.controller.signal.aborted, false, 'a slow model is not killed');
  now = 60;
  queue.activity(job, { phase: 'tool', waitingFor: 'permission', lastTool: 'Bash', lastToolAt: now });
  assert.equal(queue.status(job.id).inactivity, false);
  now = 120; queue.checkInactivity();
  assert.equal(queue.status(job.id).waitingFor, 'permission');
  assert.equal(job.controller.signal.aborted, false);
  gate.resolve('observed result'); await run;
  const state = queue.status(job.id);
  assert.equal(state.elapsedMs, 120);
  assert.equal(state.phase, 'completed');
  assert.equal(state.result, 'observed result');
  assert.equal(state.stage, 'integration');
  assert.equal(state.verification, 'finite HUD');
  assert.equal(queue.timer, null);
  assert.ok(events.some(e => e.task.inactivity && /no reported activity/.test(e.text)));
});

test('monitor and history are bounded and cleaned up', async () => {
  const queue = new MultiTasks({ pollMs: 10000, historyLimit: 2 });
  const gate = deferred();
  const run = queue.run('a', [], () => gate.promise);
  assert.ok(queue.timer);
  gate.resolve(); await run;
  assert.equal(queue.timer, null);
  await queue.run('a', [], () => 2);
  await queue.run('a', [], () => 3);
  assert.equal(queue.status().length, 2);
  assert.equal(queue.status('task-1'), null);
});

test('nested planning does not deadlock behind a queued writer blocked by its parent', async () => {
  const queue = make(), gate = deferred();
  const order = [];
  const parent = queue.run('coder', ['code'], async job => {
    await gate.promise;
    return queue.run('planner', [], () => { order.push('plan'); return 'plan'; },
      { signal: job.controller.signal, parentId: job.id });
  });
  const writer = queue.run('planner', ['code'], () => order.push('writer'));
  gate.resolve();
  assert.equal(await parent, 'plan');
  await writer;
  assert.deepEqual(order, ['plan', 'writer']);
});

test('parent cancellation removes a queued consultation without cancelling another task', async () => {
  const queue = make(), gate = deferred(), controller = new AbortController();
  const other = queue.run('planner', [], () => gate.promise);
  const child = queue.run('planner', [], () => assert.fail('child started'), { signal: controller.signal });
  const rejection = assert.rejects(child, /cancelled/);
  await tick(); controller.abort(); await rejection;
  assert.equal(queue.status('task-1').phase, 'preparing');
  gate.resolve(); await other;
});

test('optional telemetry resolves on timeout/abort and ignores late results/rejection', async () => {
  const gate = deferred();
  assert.equal(await boundedTelemetry(() => gate.promise, undefined, 5), null);
  gate.resolve('late');
  assert.equal(await boundedTelemetry(() => Promise.reject(new Error('no API')), undefined, 5), null);
  const controller = new AbortController();
  const waiting = boundedTelemetry(() => new Promise(() => {}), controller.signal, 10000);
  controller.abort();
  assert.equal(await waiting, null);
  assert.equal(await boundedTelemetry(() => 42, undefined, 5), 42);
  assert.equal(await boundedTelemetry(() => assert.fail('already aborted'), controller.signal, 5), null);
});
